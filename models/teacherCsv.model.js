const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { pool } = require('../config/db.config');
const { organizationHasMultipleBranches } = require('../utils/branchScope.util');

const failedTeacherBatchesById = new Map();
const latestFailedTeacherBatchBySchool = new Map();

function parsePostalCode(val) {
  if (val === null || val === undefined || val === '') return null;
  const cleaned = String(val).replace(/\D/g, '');
  return cleaned ? parseInt(cleaned, 10) : null;
}

class TeacherCsvModel {
  /**
   * Dynamically fetch Teacher Model column headers directly from the live MySQL database schema:
   * - teacher_master
   * - teacher_address
   * - teacher_payroll
   * - teacher_bank
   * - teacher_transport
   * - teacher_hostel
   * - teacher_social_link
   * Excludes `branch_id` if the organization has a single branch; includes it if the organization has multiple branches.
   */
  static async getDynamicHeaders(schoolIdOrReq = null) {
    await organizationHasMultipleBranches(schoolIdOrReq);

    const excludedTeacherCols = new Set([
      'id',
      'school_id',
      'picture',
      'address1',
      'address2',
      'country',
      'state',
      'city',
      'postal_code',
      'status',
      'take_attendance',
      'created_on',
      'updated_on',
      'passcode',
      'otp',
      'otp_expires_at',
    ]);

    const excludedRelatedCols = new Set([
      'id',
      'school_id',
      'branch_id',
      'teacher_id',
      'academic_year',
      'address_type',
      'status',
      'staus',
      'created_at',
      'updated_at',
      'created_on',
      'updated_on',
    ]);

    const [teacherCols] = await pool.query('SHOW COLUMNS FROM teacher_master');
    const [addrCols] = await pool.query('SHOW COLUMNS FROM teacher_address');
    const [payrollCols] = await pool.query('SHOW COLUMNS FROM teacher_payroll');
    const [bankCols] = await pool.query('SHOW COLUMNS FROM teacher_bank');
    const [transportCols] = await pool.query('SHOW COLUMNS FROM teacher_transport');
    const [hostelCols] = await pool.query('SHOW COLUMNS FROM teacher_hostel');
    const [socialCols] = await pool.query('SHOW COLUMNS FROM teacher_social_link');

    const headers = ['failure_reason'];

    // 1. teacher_master columns
    for (const c of teacherCols) {
      if (excludedTeacherCols.has(c.Field)) continue;
      if (c.Field === 'branch_id') {
        headers.push('branch_name');
      } else {
        headers.push(c.Field);
      }
    }

    // 2. teacher_address columns (current & permanent)
    for (const prefix of ['current', 'permanent']) {
      for (const c of addrCols) {
        if (excludedRelatedCols.has(c.Field)) continue;
        if (c.Field === 'same_permanent') {
          if (prefix === 'current') headers.push('same_permanent');
          continue;
        }
        headers.push(`${prefix}_${c.Field}`);
      }
    }

    // 3. teacher_payroll columns
    for (const c of payrollCols) {
      if (!excludedRelatedCols.has(c.Field)) {
        headers.push(c.Field);
      }
    }

    // 4. teacher_bank columns
    for (const c of bankCols) {
      if (!excludedRelatedCols.has(c.Field)) {
        headers.push(c.Field);
      }
    }

    // 5. teacher_transport columns
    for (const c of transportCols) {
      if (!excludedRelatedCols.has(c.Field)) {
        headers.push(c.Field);
      }
    }

    // 6. teacher_hostel columns
    for (const c of hostelCols) {
      if (!excludedRelatedCols.has(c.Field)) {
        headers.push(c.Field);
      }
    }

    // 7. teacher_social_link columns
    for (const c of socialCols) {
      if (!excludedRelatedCols.has(c.Field)) {
        headers.push(c.Field);
      }
    }

    return headers;
  }

  /**
   * Save failed teacher records batch so the user can download the failed CSV file.
   */
  static saveFailedBatch(schoolId, failedRecords) {
    const batchId = crypto.randomUUID();
    const record = {
      batchId,
      schoolId: Number(schoolId),
      failedRecords,
      createdAt: Date.now(),
    };
    failedTeacherBatchesById.set(batchId, record);
    latestFailedTeacherBatchBySchool.set(Number(schoolId), record);
    return batchId;
  }

  /**
   * Retrieve failed teacher records batch by batchId or latest for schoolId.
   */
  static getFailedBatch(batchId = null, schoolId = null) {
    if (batchId) {
      const batch = failedTeacherBatchesById.get(batchId) || null;
      if (batch && schoolId && batch.schoolId !== Number(schoolId)) {
        return null;
      }
      return batch;
    }
    if (schoolId && latestFailedTeacherBatchBySchool.has(Number(schoolId))) {
      return latestFailedTeacherBatchBySchool.get(Number(schoolId));
    }
    return null;
  }

  /**
   * Fetch the school's active subscription plan from the database.
   */
  static async getSchoolPackageLimit(schoolId) {
    const targetSchoolId = parseInt(schoolId, 10);
    if (!targetSchoolId) return null;

    const query = `
      SELECT 
        s.id AS subscription_id,
        s.school_id,
        s.plan_id,
        s.status,
        s.start_date,
        s.end_date,
        p.plan_name,
        p.plan_code,
        p.max_teachers
      FROM school_subscriptions s
      JOIN subscription_plans p ON s.plan_id = p.id
      WHERE s.school_id = ?
        AND s.status IN ('active', 'trial')
        AND DATEDIFF(DATE(s.end_date), CURDATE()) >= 0
      ORDER BY 
        CASE 
          WHEN s.status = 'active' AND LOWER(p.billing_cycle) != 'trial' THEN 1
          ELSE 2
        END ASC,
        s.id DESC
      LIMIT 1
    `;

    const [rows] = await pool.query(query, [targetSchoolId]);
    return rows.length > 0 ? rows[0] : null;
  }

  /**
   * Count existing active teachers for the school in teacher_master.
   */
  static async getCurrentTeacherCount(schoolId) {
    const targetSchoolId = parseInt(schoolId, 10);
    const [rows] = await pool.query(
      'SELECT COUNT(id) AS count FROM teacher_master WHERE school_id = ? AND status != 4',
      [targetSchoolId]
    );
    return Number(rows[0]?.count || 0);
  }

  /**
   * Validate active subscription and teacher package limit before processing.
   */
  static async validatePackageLimit(schoolId, uploadedCount) {
    const subscription = await this.getSchoolPackageLimit(schoolId);

    if (!subscription) {
      return {
        allowed: false,
        statusCode: 402,
        code: 'SUBSCRIPTION_REQUIRED',
        message: 'No active subscription found for your school. Please select a subscription plan to continue.',
      };
    }

    const maxLimit = Number(subscription.max_teachers);
    const currentCount = await this.getCurrentTeacherCount(schoolId);
    const totalAfterUpload = currentCount + uploadedCount;

    if (maxLimit > 0 && (uploadedCount > maxLimit || totalAfterUpload > maxLimit)) {
      const remainingLimit = Math.max(0, maxLimit - currentCount);

      const message =
        uploadedCount > maxLimit || currentCount === 0
          ? `Your current package allows a maximum of ${maxLimit} teachers. You cannot upload ${uploadedCount} teachers. Please upgrade your package to continue.`
          : `Your current package allows a maximum of ${maxLimit} teachers. You already have ${currentCount} teachers and cannot upload ${uploadedCount} teachers (remaining limit: ${remainingLimit}). Please upgrade your package to continue.`;

      return {
        allowed: false,
        statusCode: 403,
        code: 'TEACHER_QUOTA_EXCEEDED',
        planName: subscription.plan_name,
        maxLimit,
        currentCount,
        uploadedCount,
        remainingLimit,
        message,
      };
    }

    return {
      allowed: true,
      planName: subscription.plan_name,
      maxLimit,
      currentCount,
      uploadedCount,
      remainingLimit: maxLimit > 0 ? Math.max(0, maxLimit - totalAfterUpload) : null,
    };
  }

  /**
   * Resolve and validate branch ID for the school from branch_master:
   * - Single-branch organization:
   *   - If branch name is provided in CSV/Excel, validate it against the existing branch record.
   *   - If not provided, automatically assign the school's default/single branch.
   * - Multiple-branch organization:
   *   - Branch name must be provided in CSV/Excel and match an existing active branch record.
   *   - Never assigns a random or default branch if missing or invalid.
   */
  static async resolveBranchId(schoolId, branchValue = null, connection = pool) {
    const cleanBranch =
      branchValue !== null && branchValue !== undefined ? String(branchValue).trim() : '';

    if (!cleanBranch) {
      throw new Error('Branch name (branch_name) is required.');
    }

    const lowerBranch = cleanBranch.toLowerCase();
    const isNumeric = /^\d+$/.test(cleanBranch);

    const [bRows] = await connection.query(
      `SELECT id FROM branch_master
       WHERE school_id = ? AND status != 4
         AND (
           ${isNumeric ? 'id = ? OR ' : ''}
           LOWER(TRIM(branch_name)) = ?
           OR LOWER(TRIM(branch_code)) = ?
         )
       LIMIT 1`,
      isNumeric
        ? [schoolId, Number(cleanBranch), lowerBranch, lowerBranch]
        : [schoolId, lowerBranch, lowerBranch]
    );

    if (bRows.length === 0) {
      throw new Error(`Branch "${cleanBranch}" does not exist for this school.`);
    }

    return Number(bRows[0].id);
  }

  /**
   * Resolve academic year ID from academic_year_master by value/ID/formatted range.
   */
  static async resolveAcademicYearId(connection, schoolId, branchId, academicYearVal) {
    if (academicYearVal === undefined || academicYearVal === null || String(academicYearVal).trim() === '') {
      throw new Error('Academic year (academic_year) is required.');
    }

    const trimmed = String(academicYearVal).trim();
    const normalize = (val) => {
      if (val === undefined || val === null) return '';
      return String(val)
        .replace(/\(\s*current\s*\)/gi, '')
        .replace(/[\u2010-\u2015\u2212\/]/g, '-')
        .replace(/\bto\b/gi, '-')
        .replace(/\s+/g, '')
        .trim()
        .toLowerCase();
    };

    const expandShortRange = (norm) => {
      const m = norm.match(/^((?:19|20)\d{2})-(\d{2})$/);
      if (m) {
        return `${m[1]}-${m[1].slice(0, 2)}${m[2]}`;
      }
      return norm;
    };

    const inputNorm = normalize(trimmed);
    const inputExpanded = expandShortRange(inputNorm);
    const isNumeric = /^\d+$/.test(trimmed);

    const [rows] = await connection.query(
      `SELECT id, school_id, branch_id, academic_year, start_date, end_date, is_current, status
       FROM academic_year_master
       WHERE school_id = ? AND (status != 4 OR status IS NULL)`,
      [schoolId]
    );

    if (!rows || rows.length === 0) {
      throw new Error(`Invalid academic_year: "${trimmed}" does not exist.`);
    }

    const targetBranch = branchId !== null && branchId !== undefined ? Number(branchId) : null;
    const sortedRows = [...rows].sort((a, b) => {
      const branchRank = (r) => {
        if (targetBranch && Number(r.branch_id) === targetBranch) return 0;
        if (r.branch_id === null || r.branch_id === undefined || Number(r.branch_id) === 0) return 1;
        return 2;
      };
      const brDiff = branchRank(a) - branchRank(b);
      if (brDiff !== 0) return brDiff;

      const statusA = Number(a.status) === 1 ? 0 : 1;
      const statusB = Number(b.status) === 1 ? 0 : 1;
      if (statusA !== statusB) return statusA - statusB;

      const currA = Number(a.is_current) === 1 ? 0 : 1;
      const currB = Number(b.is_current) === 1 ? 0 : 1;
      if (currA !== currB) return currA - currB;

      return Number(b.id) - Number(a.id);
    });

    const monthNamesFull = [
      'january', 'february', 'march', 'april', 'may', 'june',
      'july', 'august', 'september', 'october', 'november', 'december',
    ];
    const monthNamesShort = [
      'jan', 'feb', 'mar', 'apr', 'may', 'jun',
      'jul', 'aug', 'sep', 'oct', 'nov', 'dec',
    ];

    const getRowCandidates = (r) => {
      const rawNorm = normalize(r.academic_year);
      const rawExpanded = expandShortRange(rawNorm);
      const derived = new Set();

      let startY = null;
      let endY = null;
      let startM = null;
      let endM = null;

      if (r.start_date) {
        const sm = String(r.start_date).match(/^(\d{4})(?:-(\d{1,2}))?/);
        if (sm) {
          startY = parseInt(sm[1], 10);
          if (sm[2]) startM = parseInt(sm[2], 10) - 1;
        }
      }
      if (r.end_date) {
        const em = String(r.end_date).match(/^(\d{4})(?:-(\d{1,2}))?/);
        if (em) {
          endY = parseInt(em[1], 10);
          if (em[2]) endM = parseInt(em[2], 10) - 1;
        }
      }
      if (!startY && r.academic_year) {
        const ym = String(r.academic_year).match(/^(\d{4})/);
        if (ym) startY = parseInt(ym[1], 10);
      }

      if (startY && endY) {
        derived.add(`${startY}-${endY}`);
        if (endY <= startY) {
          derived.add(`${startY}-${startY + 1}`);
        }
      } else if (startY) {
        derived.add(`${startY}-${startY + 1}`);
      }

      if (r.academic_year && /^\d{4}$/.test(String(r.academic_year).trim())) {
        const y4 = parseInt(String(r.academic_year).trim(), 10);
        derived.add(`${y4}-${y4 + 1}`);
      }

      if (startY && endY && startM !== null && endM !== null && startM >= 0 && startM < 12 && endM >= 0 && endM < 12) {
        derived.add(`${monthNamesFull[startM]}${startY}-${monthNamesFull[endM]}${endY}`);
        derived.add(`${monthNamesShort[startM]}${startY}-${monthNamesShort[endM]}${endY}`);
      }

      if (r.start_date && r.end_date) {
        derived.add(normalize(`${r.start_date}-${r.end_date}`));
      }

      return { rawNorm, rawExpanded, derived, startY };
    };

    const rowMeta = sortedRows.map((r) => ({ row: r, ...getRowCandidates(r) }));

    // 1. Exact match on raw academic_year column (normalized)
    for (const item of rowMeta) {
      if (
        item.rawNorm &&
        (item.rawNorm === inputNorm ||
          item.rawNorm === inputExpanded ||
          item.rawExpanded === inputNorm ||
          item.rawExpanded === inputExpanded)
      ) {
        return Number(item.row.id);
      }
    }

    // 2. Match on formatted year range / month-year title derived from start_date & end_date
    for (const item of rowMeta) {
      if (item.derived.has(inputNorm) || item.derived.has(inputExpanded)) {
        return Number(item.row.id);
      }
    }

    // 3. Match on numeric ID
    if (isNumeric) {
      const numVal = Number(trimmed);
      for (const item of rowMeta) {
        if (Number(item.row.id) === numVal) {
          return Number(item.row.id);
        }
      }
    }

    // 4. Match 4-digit year input against start year of a range record
    if (/^\d{4}$/.test(inputNorm)) {
      const y4 = Number(inputNorm);
      for (const item of rowMeta) {
        if (item.startY === y4 || (item.rawNorm && item.rawNorm.startsWith(`${inputNorm}-`))) {
          return Number(item.row.id);
        }
      }
    }

    throw new Error(`Invalid academic_year: "${trimmed}" does not exist.`);
  }

  /**
   * Resolve master table lookup values when either an ID or a display name is provided.
   */
  static async resolveMasterValue(
    connection,
    table,
    nameColumn,
    value,
    schoolId = null,
    idColumn = 'id',
    branchId = null,
    extraFilter = null,
    fieldLabel = null
  ) {
    if (value === undefined || value === null || String(value).trim() === '') return null;
    const trimmed = String(value).trim();
    const lowerTrimmed = trimmed.toLowerCase();
    const noSpaceLower = lowerTrimmed.replace(/\s+/g, '');
    const isNumeric = /^\d+$/.test(trimmed);

    let sql = `SELECT \`${idColumn}\` AS id FROM \`${table}\` WHERE (${
      isNumeric ? `\`${idColumn}\` = ? OR ` : ''
    }LOWER(TRIM(\`${nameColumn}\`)) = ? OR REPLACE(LOWER(TRIM(\`${nameColumn}\`)), ' ', '') = ?)`;
    const params = isNumeric ? [Number(trimmed), lowerTrimmed, noSpaceLower] : [lowerTrimmed, noSpaceLower];
    if (schoolId !== null) {
      sql += ` AND school_id = ?`;
      params.push(schoolId);
    }
    if (branchId !== null && branchId !== undefined) {
      sql += ` AND (branch_id = ? OR branch_id IS NULL)`;
      params.push(branchId);
    }
    if (extraFilter && extraFilter.column && extraFilter.value !== null && extraFilter.value !== undefined) {
      sql += ` AND \`${extraFilter.column}\` = ?`;
      params.push(extraFilter.value);
    }
    sql += ` LIMIT 1`;
    const [rows] = await connection.query(sql, params);
    if (!rows || rows.length === 0) {
      throw new Error(`Invalid ${fieldLabel || nameColumn}: "${trimmed}" does not exist.`);
    }
    return Number(rows[0].id);
  }

  /**
   * Check which teacher_ids, email addresses, or phone numbers already exist in teacher_master.
   */
  static async checkExistingDuplicates(schoolId, teacherIds = [], emails = [], phones = []) {
    const duplicateTeacherIds = new Set();
    const duplicateEmails = new Set();
    const duplicatePhones = new Set();

    if (teacherIds.length > 0) {
      const placeholders = teacherIds.map(() => '?').join(', ');
      const [rows] = await pool.query(
        `SELECT teacher_id FROM teacher_master WHERE school_id = ? AND status != 4 AND LOWER(TRIM(teacher_id)) IN (${placeholders})`,
        [schoolId, ...teacherIds.map((v) => String(v).trim().toLowerCase())]
      );
      rows.forEach((r) => {
        if (r.teacher_id) duplicateTeacherIds.add(String(r.teacher_id).trim().toLowerCase());
      });
    }

    if (emails.length > 0) {
      const placeholders = emails.map(() => '?').join(', ');
      const [rows] = await pool.query(
        `SELECT email_address FROM teacher_master WHERE school_id = ? AND status != 4 AND LOWER(TRIM(email_address)) IN (${placeholders})`,
        [schoolId, ...emails.map((v) => String(v).trim().toLowerCase())]
      );
      rows.forEach((r) => {
        if (r.email_address) duplicateEmails.add(String(r.email_address).trim().toLowerCase());
      });
    }

    if (phones.length > 0) {
      const placeholders = phones.map(() => '?').join(', ');
      const [rows] = await pool.query(
        `SELECT primary_contact_number FROM teacher_master WHERE school_id = ? AND status != 4 AND LOWER(TRIM(primary_contact_number)) IN (${placeholders})`,
        [schoolId, ...phones.map((v) => String(v).trim().toLowerCase())]
      );
      rows.forEach((r) => {
        if (r.primary_contact_number) duplicatePhones.add(String(r.primary_contact_number).trim().toLowerCase());
      });
    }

    return { duplicateTeacherIds, duplicateEmails, duplicatePhones };
  }

  /**
   * Insert a single Teacher record and its related tables inside a database transaction
   * matching TeacherModel.createTeacher in the GrowVidya server:
   * - teacher_master
   * - teacher_address (current & permanent)
   * - teacher_class_assign
   * - teacher_payroll
   * - teacher_bank & beneficiary_master (user_type = 2)
   * - teacher_transport
   * - teacher_hostel
   * - teacher_social_link
   */
  static async insertSingleTeacher(connection, schoolId, row) {
    await connection.beginTransaction();

    try {
      const branchId =
        row._resolvedBranchId !== undefined
          ? row._resolvedBranchId
          : await this.resolveBranchId(schoolId, row.branch_id, connection);
      const academicYearId = await this.resolveAcademicYearId(connection, schoolId, branchId, row.academic_year);

      const classId = await this.resolveMasterValue(
        connection,
        'class_master',
        'class_name',
        row.class,
        schoolId,
        'id',
        branchId
      );
      const sectionId = await this.resolveMasterValue(
        connection,
        'section_master',
        'section_name',
        row.section,
        schoolId,
        'id',
        branchId,
        classId ? { column: 'class_id', value: classId } : null
      );
      const subjectId = await this.resolveMasterValue(
        connection,
        'subject_master',
        'subject_name',
        row.subject,
        schoolId,
        'id',
        branchId,
        classId ? { column: 'class_id', value: classId } : null
      );
      const genderId = await this.resolveMasterValue(connection, 'gender_master', 'gender', row.gender);
      const bloodGroupId = await this.resolveMasterValue(connection, 'blood_group_master', 'blood_group', row.blood_group);
      const maritalId = await this.resolveMasterValue(connection, 'marital_master', 'marital_status', row.marital_status);

      const trimmedEmail =
        row.email_address && String(row.email_address).trim() ? String(row.email_address).trim() : null;
      const trimmedPhone =
        row.primary_contact_number && String(row.primary_contact_number).trim()
          ? String(row.primary_contact_number).trim()
          : null;

      if (trimmedEmail) {
        const [emailRows] = await connection.query(
          'SELECT id FROM teacher_master WHERE school_id = ? AND status != 4 AND LOWER(TRIM(email_address)) = LOWER(TRIM(?)) LIMIT 1',
          [schoolId, trimmedEmail]
        );
        if (emailRows.length > 0) {
          throw new Error(`Email address "${trimmedEmail}" already exists in the system.`);
        }
      }

      if (trimmedPhone) {
        const [phoneRows] = await connection.query(
          'SELECT id FROM teacher_master WHERE school_id = ? AND status != 4 AND LOWER(TRIM(primary_contact_number)) = LOWER(TRIM(?)) LIMIT 1',
          [schoolId, trimmedPhone]
        );
        if (phoneRows.length > 0) {
          throw new Error(`Primary contact number "${trimmedPhone}" already exists in the system.`);
        }
      }

      if (!row.password || !String(row.password).trim()) {
        throw new Error('Password (password) is required.');
      }
      const hashedPassword = await bcrypt.hash(String(row.password).trim(), 10);

      const teacherStatus = 1;
      const takeAttendance = 2;

      if (!row.teacher_id || !String(row.teacher_id).trim()) {
        throw new Error('Teacher ID (teacher_id) is required.');
      }
      const teacherCode = String(row.teacher_id).trim();

      // 1. Insert into teacher_master
      const [teacherResult] = await connection.query(
        `INSERT INTO teacher_master (
          school_id, branch_id, picture, academic_year, teacher_id, first_name, last_name, class, section, subject,
          gender, primary_contact_number, email_address, blood_group, date_of_joining, father_name, mother_name,
          date_of_birth, marital_status, language_known, qualification, work_experience, previous_school_name,
          previous_school_address, previous_school_phone, pan_number, status, notes,
          take_attendance, password, created_on
        ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
        [
          schoolId,
          branchId,
          academicYearId,
          teacherCode,
          row.first_name || '',
          row.last_name || '',
          classId || null,
          sectionId || null,
          subjectId || null,
          genderId,
          trimmedPhone,
          trimmedEmail,
          bloodGroupId || null,
          row.date_of_joining || null,
          row.father_name || null,
          row.mother_name || null,
          row.date_of_birth || null,
          maritalId || null,
          row.language_known || null,
          row.qualification || null,
          row.work_experience || null,
          row.previous_school_name || null,
          row.previous_school_address || null,
          row.previous_school_phone || null,
          row.pan_number || null,
          teacherStatus,
          row.notes || null,
          takeAttendance,
          hashedPassword,
        ]
      );

      const newTeacherId = teacherResult.insertId;

      // 2. Insert into teacher_address (Current & Permanent)
      const curAddr = row.current_address || {};
      const hasCurrentAddr = Object.values(curAddr).some((v) => v !== null && v !== '');
      if (hasCurrentAddr) {
        const curCountryId = await this.resolveMasterValue(connection, 'countries', 'name', curAddr.country);
        const curStateId = await this.resolveMasterValue(connection, 'states', 'state', curAddr.state, null, 'id_state');
        const curCityId = await this.resolveMasterValue(connection, 'cities', 'name', curAddr.city);
        const samePerm = row.same_permanent ? 1 : 0;

        await connection.query(
          `INSERT INTO teacher_address (
            school_id, branch_id, teacher_id, address1, address2, country, state, city, postal_code, same_permanent, address_type, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`,
          [
            schoolId,
            branchId,
            newTeacherId,
            curAddr.address1 || '',
            curAddr.address2 || '',
            curCountryId || null,
            curStateId || null,
            curCityId || null,
            parsePostalCode(curAddr.postal_code),
            samePerm,
          ]
        );

        const permAddr = row.permanent_address || {};
        const hasPermAddr = Object.values(permAddr).some((v) => v !== null && v !== '');
        if (!samePerm && hasPermAddr) {
          const permCountryId = await this.resolveMasterValue(connection, 'countries', 'name', permAddr.country);
          const permStateId = await this.resolveMasterValue(connection, 'states', 'state', permAddr.state, null, 'id_state');
          const permCityId = await this.resolveMasterValue(connection, 'cities', 'name', permAddr.city);

          await connection.query(
            `INSERT INTO teacher_address (
              school_id, branch_id, teacher_id, address1, address2, country, state, city, postal_code, same_permanent, address_type, status
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 2, 2)`,
            [
              schoolId,
              branchId,
              newTeacherId,
              permAddr.address1 || '',
              permAddr.address2 || '',
              permCountryId || null,
              permStateId || null,
              permCityId || null,
              parsePostalCode(permAddr.postal_code),
            ]
          );
        }
      }

      // 3. Insert into teacher_class_assign if class is provided
      if (classId) {
        const assignStatus = teacherStatus === 2 ? 4 : 1;
        await connection.query(
          `INSERT INTO teacher_class_assign (
            school_id, branch_id, teacher_id, class_id, subject_id, academic_year, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [schoolId, branchId, newTeacherId, classId, subjectId || 0, academicYearId, assignStatus]
        );
      }

      // 4. Insert into teacher_payroll
      const payroll = row.payroll || {};
      if (
        payroll.epf_no ||
        payroll.basic_salary !== null ||
        payroll.contract_type ||
        payroll.work_shift ||
        payroll.work_location ||
        payroll.date_of_leaving
      ) {
        const contractTypeId = await this.resolveMasterValue(
          connection,
          'contract_type_master',
          'contract_type',
          payroll.contract_type
        );
        const shiftId = await this.resolveMasterValue(
          connection,
          'shift_master',
          'shift_name',
          payroll.work_shift,
          schoolId,
          'id',
          branchId
        );

        await connection.query(
          `INSERT INTO teacher_payroll (
            school_id, branch_id, teacher_id, academic_year, epf_no, basic_salary, contract_type, work_shift, work_location, date_of_leaving, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          [
            schoolId,
            branchId,
            newTeacherId,
            academicYearId,
            payroll.epf_no || '',
            Number(payroll.basic_salary || 0),
            contractTypeId || null,
            shiftId || null,
            payroll.work_location || '',
            payroll.date_of_leaving || null,
          ]
        );
      }

      // 5. Insert into teacher_bank & beneficiary_master (user_type = 2)
      const bank = row.bank || {};
      if (bank.account_name || bank.account_number || bank.bank_name || bank.ifsc_code || bank.branch_name) {
        await connection.query(
          `INSERT INTO teacher_bank (
            school_id, branch_id, teacher_id, academic_year, account_name, account_number, bank_name, ifsc_code, branch_name, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          [
            schoolId,
            branchId,
            newTeacherId,
            academicYearId,
            bank.account_name || '',
            bank.account_number || '',
            bank.bank_name || '',
            bank.ifsc_code || '',
            bank.branch_name || '',
          ]
        );

        if (bank.bank_name && bank.account_number) {
          await connection.query(
            `INSERT INTO beneficiary_master (
              school_id, branch_id, user_type, employee_id, basic_salary, status
            ) VALUES (?, ?, 2, ?, ?, 1)`,
            [schoolId, branchId, newTeacherId, payroll.basic_salary]
          );
        }
      }

      // 6. Insert into teacher_transport
      const transport = row.transport || {};
      if (transport.route || transport.vehicle_number || transport.pickup_point || transport.drop_point) {
        const routeId = await this.resolveMasterValue(
          connection,
          'trans_route_master',
          'transport_route',
          transport.route,
          schoolId,
          'id',
          branchId
        );
        const vehicleId = await this.resolveMasterValue(
          connection,
          'bus_master',
          'number_plate',
          transport.vehicle_number,
          schoolId,
          'id',
          branchId
        );

        await connection.query(
          `INSERT INTO teacher_transport (
            school_id, branch_id, teacher_id, academic_year, route, vehicle_number, pickup_point, drop_point, staus
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          [
            schoolId,
            branchId,
            newTeacherId,
            academicYearId,
            routeId || null,
            vehicleId || null,
            transport.pickup_point || '',
            transport.drop_point || '',
          ]
        );
      }

      // 7. Insert into teacher_hostel
      const hostel = row.hostel || {};
      if (hostel.hostel_name || hostel.room_number) {
        const hostelId = await this.resolveMasterValue(
          connection,
          'hostel_name_master',
          'hostel_name',
          hostel.hostel_name,
          schoolId,
          'id',
          branchId
        );
        const roomId = await this.resolveMasterValue(
          connection,
          'hostel_room_master',
          'room_number',
          hostel.room_number,
          schoolId,
          'id',
          branchId,
          hostelId ? { column: 'hostel_id', value: hostelId } : null
        );

        await connection.query(
          `INSERT INTO teacher_hostel (
            school_id, branch_id, teacher_id, academic_year, hostel_name, room_number, status
          ) VALUES (?, ?, ?, ?, ?, ?, 1)`,
          [schoolId, branchId, newTeacherId, academicYearId, hostelId || null, roomId || null]
        );
      }

      // 8. Insert into teacher_social_link
      const social = row.social || {};
      if (
        social.facebook_link ||
        social.instagram_link ||
        social.linkedin_link ||
        social.youtube_link ||
        social.twitter_link
      ) {
        await connection.query(
          `INSERT INTO teacher_social_link (
            school_id, branch_id, teacher_id, academic_year, facebook_link, instagram_link, linkedin_link, youtube_link, twitter_link, staus
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          [
            schoolId,
            branchId,
            newTeacherId,
            academicYearId,
            social.facebook_link || '',
            social.instagram_link || '',
            social.linkedin_link || '',
            social.youtube_link || '',
            social.twitter_link || '',
          ]
        );
      }

      await connection.commit();
      return newTeacherId;
    } catch (error) {
      await connection.rollback();
      throw error;
    }
  }

  /**
   * Process and store CSV teacher records step by step in small sequential batches.
   * Validates each record before inserting, saves valid records even if others fail,
   * and prevents duplicate insertions when failed records are corrected and re-uploaded.
   */
  static async processTeachersInBatches(schoolId, rows, customBatchSize = null) {
    const parsedBatchSize = parseInt(customBatchSize || process.env.CSV_BATCH_SIZE, 10);
    const batchSize = parsedBatchSize > 0 ? parsedBatchSize : Math.max(1, Math.ceil(rows.length / 10));

    const seenTeacherIds = new Set();
    const seenEmails = new Set();
    const seenPhones = new Set();
    const insertedIds = [];
    const failedRecords = [];
    let batchesProcessed = 0;

    const connection = await pool.getConnection();

    try {
      for (let offset = 0; offset < rows.length; offset += batchSize) {
        const batchRows = rows.slice(offset, offset + batchSize);
        batchesProcessed += 1;

        const batchTeacherIds = batchRows
          .map((r) => (r.teacher_id ? String(r.teacher_id).trim().toLowerCase() : ''))
          .filter(Boolean);
        const batchEmails = batchRows
          .map((r) => (r.email_address ? String(r.email_address).trim().toLowerCase() : ''))
          .filter(Boolean);
        const batchPhones = batchRows
          .map((r) => (r.primary_contact_number ? String(r.primary_contact_number).trim().toLowerCase() : ''))
          .filter(Boolean);

        const { duplicateTeacherIds, duplicateEmails, duplicatePhones } =
          await this.checkExistingDuplicates(schoolId, batchTeacherIds, batchEmails, batchPhones);

        for (const row of batchRows) {
          const reasons = [];
          const tryResolve = async (fn) => {
            try {
              return await fn();
            } catch (err) {
              reasons.push(err.message);
              return null;
            }
          };

          const resolvedBranchId = await tryResolve(() =>
            this.resolveBranchId(schoolId, row.branch_id, connection)
          );

          if (!row.teacher_id) {
            reasons.push('Teacher ID (teacher_id) is required.');
          }
          if (!row.academic_year) {
            reasons.push('Academic year (academic_year) is required.');
          }
          if (!row.first_name) {
            reasons.push('First name (first_name) is required.');
          }
          if (!row.email_address) {
            reasons.push('Email address (email_address) is required.');
          }
          if (!row.primary_contact_number) {
            reasons.push('Primary contact number (primary_contact_number) is required.');
          }
          if (!row.password) {
            reasons.push('Password (password) is required.');
          }

          const lowerTeacherId = row.teacher_id ? String(row.teacher_id).trim().toLowerCase() : '';
          if (lowerTeacherId) {
            if (duplicateTeacherIds.has(lowerTeacherId)) {
              reasons.push(`Teacher ID "${row.teacher_id}" already exists in the system.`);
            } else if (seenTeacherIds.has(lowerTeacherId)) {
              reasons.push(`Duplicate Teacher ID "${row.teacher_id}" in uploaded file.`);
            }
            seenTeacherIds.add(lowerTeacherId);
          }

          const lowerEmail = row.email_address ? String(row.email_address).trim().toLowerCase() : '';
          if (lowerEmail) {
            if (duplicateEmails.has(lowerEmail)) {
              reasons.push(`Email address "${row.email_address}" already exists in the system.`);
            } else if (seenEmails.has(lowerEmail)) {
              reasons.push(`Duplicate email address "${row.email_address}" in uploaded file.`);
            }
            seenEmails.add(lowerEmail);
          }

          const lowerPhone = row.primary_contact_number
            ? String(row.primary_contact_number).trim().toLowerCase()
            : '';
          if (lowerPhone) {
            if (duplicatePhones.has(lowerPhone)) {
              reasons.push(`Primary contact number "${row.primary_contact_number}" already exists in the system.`);
            } else if (seenPhones.has(lowerPhone)) {
              reasons.push(`Duplicate primary contact number "${row.primary_contact_number}" in uploaded file.`);
            }
            seenPhones.add(lowerPhone);
          }

          // Validate all master table lookups and address fields so all errors are collected on the first upload
          if (row.academic_year) {
            await tryResolve(() =>
              this.resolveAcademicYearId(connection, schoolId, resolvedBranchId, row.academic_year)
            );
          }

          const classId = await tryResolve(() =>
            this.resolveMasterValue(
              connection,
              'class_master',
              'class_name',
              row.class,
              schoolId,
              'id',
              resolvedBranchId,
              null,
              'class'
            )
          );

          await tryResolve(() =>
            this.resolveMasterValue(
              connection,
              'section_master',
              'section_name',
              row.section,
              schoolId,
              'id',
              resolvedBranchId,
              classId ? { column: 'class_id', value: classId } : null,
              'section'
            )
          );

          await tryResolve(() =>
            this.resolveMasterValue(
              connection,
              'subject_master',
              'subject_name',
              row.subject,
              schoolId,
              'id',
              resolvedBranchId,
              classId ? { column: 'class_id', value: classId } : null,
              'subject'
            )
          );

          await tryResolve(() =>
            this.resolveMasterValue(connection, 'gender_master', 'gender', row.gender, null, 'id', null, null, 'gender')
          );
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'blood_group_master', 'blood_group', row.blood_group, null, 'id', null, null, 'blood_group')
          );
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'marital_master', 'marital_status', row.marital_status, null, 'id', null, null, 'marital_status')
          );

          const curAddr = row.current_address || {};
          const hasCurrentAddr = Object.values(curAddr).some((v) => v !== null && v !== '');
          if (hasCurrentAddr) {
            await tryResolve(() =>
              this.resolveMasterValue(connection, 'countries', 'name', curAddr.country, null, 'id', null, null, 'current_country')
            );
            await tryResolve(() =>
              this.resolveMasterValue(connection, 'states', 'state', curAddr.state, null, 'id_state', null, null, 'current_state')
            );
            await tryResolve(() =>
              this.resolveMasterValue(connection, 'cities', 'name', curAddr.city, null, 'id', null, null, 'current_city')
            );
          }

          const samePerm = row.same_permanent ? 1 : 0;
          const permAddr = row.permanent_address || {};
          const hasPermAddr = Object.values(permAddr).some((v) => v !== null && v !== '');
          if (!samePerm && hasPermAddr) {
            await tryResolve(() =>
              this.resolveMasterValue(connection, 'countries', 'name', permAddr.country, null, 'id', null, null, 'permanent_country')
            );
            await tryResolve(() =>
              this.resolveMasterValue(connection, 'states', 'state', permAddr.state, null, 'id_state', null, null, 'permanent_state')
            );
            await tryResolve(() =>
              this.resolveMasterValue(connection, 'cities', 'name', permAddr.city, null, 'id', null, null, 'permanent_city')
            );
          }

          const payroll = row.payroll || {};
          if (
            payroll.epf_no ||
            payroll.basic_salary !== null ||
            payroll.contract_type ||
            payroll.work_shift ||
            payroll.work_location ||
            payroll.date_of_leaving
          ) {
            await tryResolve(() =>
              this.resolveMasterValue(connection, 'contract_type_master', 'contract_type', payroll.contract_type, null, 'id', null, null, 'contract_type')
            );
            await tryResolve(() =>
              this.resolveMasterValue(connection, 'shift_master', 'shift_name', payroll.work_shift, schoolId, 'id', resolvedBranchId, null, 'work_shift')
            );
          }

          const transport = row.transport || {};
          if (transport.route || transport.vehicle_number || transport.pickup_point || transport.drop_point) {
            await tryResolve(() =>
              this.resolveMasterValue(connection, 'trans_route_master', 'transport_route', transport.route, schoolId, 'id', resolvedBranchId, null, 'route')
            );
            await tryResolve(() =>
              this.resolveMasterValue(connection, 'bus_master', 'number_plate', transport.vehicle_number, schoolId, 'id', resolvedBranchId, null, 'vehicle_number')
            );
          }

          const hostel = row.hostel || {};
          if (hostel.hostel_name || hostel.room_number) {
            const hostelId = await tryResolve(() =>
              this.resolveMasterValue(connection, 'hostel_name_master', 'hostel_name', hostel.hostel_name, schoolId, 'id', resolvedBranchId, null, 'hostel_name')
            );
            await tryResolve(() =>
              this.resolveMasterValue(
                connection,
                'hostel_room_master',
                'room_number',
                hostel.room_number,
                schoolId,
                'id',
                resolvedBranchId,
                hostelId ? { column: 'hostel_id', value: hostelId } : null,
                'room_number'
              )
            );
          }

          if (reasons.length > 0) {
            failedRecords.push({
              row_number: row._rowNumber,
              teacher_id: row.teacher_id,
              first_name: row.first_name,
              last_name: row.last_name,
              email_address: row.email_address,
              primary_contact_number: row.primary_contact_number,
              failure_reason: reasons.join(' '),
              teacher_data: row._flatRow,
            });
            continue;
          }

          try {
            row._resolvedBranchId = resolvedBranchId;
            const newId = await this.insertSingleTeacher(
              connection,
              schoolId,
              row
            );
            insertedIds.push(newId);
          } catch (dbErr) {
            failedRecords.push({
              row_number: row._rowNumber,
              teacher_id: row.teacher_id,
              first_name: row.first_name,
              last_name: row.last_name,
              email_address: row.email_address,
              primary_contact_number: row.primary_contact_number,
              failure_reason: dbErr.sqlMessage || dbErr.message,
              teacher_data: row._flatRow,
            });
          }
        }
      }
    } finally {
      connection.release();
    }

    let failedBatchId = null;
    if (failedRecords.length > 0) {
      failedBatchId = this.saveFailedBatch(schoolId, failedRecords);
    }

    return {
      totalTeachers: rows.length,
      successfullyUploaded: insertedIds.length,
      remainingFailed: failedRecords.length,
      batchesProcessed,
      teacherIds: insertedIds,
      failedRecords,
      failedBatchId,
    };
  }
}

module.exports = TeacherCsvModel;
