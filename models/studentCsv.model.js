const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { pool } = require('../config/db.config');
const { organizationHasMultipleBranches } = require('../utils/branchScope.util');

// Stores failed upload batches in memory keyed by batchId and schoolId for CSV download
const failedBatchesById = new Map();
const latestFailedBatchBySchool = new Map();

class StudentCsvModel {
  /**
   * Dynamically fetch student upload column headers from the live MySQL database schema.
   * Excludes `branch_id` if the organization has a single branch; includes it if the organization has multiple branches.
   */
  static async getDynamicTemplateHeaders(schoolIdOrReq = null) {
    await organizationHasMultipleBranches(schoolIdOrReq);

    const excludedColumns = new Set([
      'id',
      'school_id',
      'student_id',
      'parent_id',
      'parent_type',
      'address_type',
      'status',
      'created_at',
      'updated_at',
      'picture',
      'has_siblings',
      'has_transport',
      'has_hostel',
      'passcode',
      'otp',
      'otp_expires_at',
    ]);

    const [studentCols] = await pool.query('SHOW COLUMNS FROM student_master');
    const [parentCols] = await pool.query('SHOW COLUMNS FROM parent_master');
    const [parentAddrCols] = await pool.query('SHOW COLUMNS FROM parent_master_address');
    const [studentAddrCols] = await pool.query('SHOW COLUMNS FROM student_address');
    const [transportCols] = await pool.query('SHOW COLUMNS FROM student_transport');
    const [hostelCols] = await pool.query('SHOW COLUMNS FROM student_hostel');
    const [medicalCols] = await pool.query('SHOW COLUMNS FROM student_medical_history');
    const [prevSchoolCols] = await pool.query('SHOW COLUMNS FROM previous_school_address');

    const headers = ['failure_reason'];
    const stripIdSuffix = (fieldName) => String(fieldName || '').replace(/_id$/i, '');

    // 1. student_master columns
    for (const c of studentCols) {
      if (excludedColumns.has(c.Field)) continue;
      if (c.Field === 'branch_id') headers.push('branch_name');
      else headers.push(stripIdSuffix(c.Field));
    }

    // 2. Father & Mother columns from parent_master + parent_master_address
    for (const prefix of ['father', 'mother']) {
      for (const c of parentCols) {
        if (excludedColumns.has(c.Field) || c.Field === 'branch_id' || c.Field === 'password' || c.Field === 'status' || c.Field === 'relation') {
          continue;
        }
        headers.push(`${prefix}_${stripIdSuffix(c.Field)}`);
      }
      for (const c of parentAddrCols) {
        if (excludedColumns.has(c.Field) || c.Field === 'branch_id') continue;
        if (c.Field === 'address1') headers.push(`${prefix}_address_1`);
        else if (c.Field === 'address2') headers.push(`${prefix}_address_2`);
        else headers.push(`${prefix}_${stripIdSuffix(c.Field)}`);
      }
    }

    // 3. Guardian columns from parent_master
    headers.push('guardian_relation');
    for (const c of parentCols) {
      if (excludedColumns.has(c.Field) || c.Field === 'branch_id' || c.Field === 'password' || c.Field === 'status') {
        continue;
      }
      headers.push(`other_guardian_${stripIdSuffix(c.Field)}`);
    }

    // 4. Current & Permanent Address columns from student_address
    for (const prefix of ['current', 'permanent']) {
      for (const c of studentAddrCols) {
        if (excludedColumns.has(c.Field) || c.Field === 'branch_id') continue;
        if (c.Field === 'same_permanent') {
          if (prefix === 'current') headers.push('same_permanent');
          continue;
        }
        if (c.Field === 'address1') headers.push(`${prefix}_address_1`);
        else if (c.Field === 'address2') headers.push(`${prefix}_address_2`);
        else headers.push(`${prefix}_${stripIdSuffix(c.Field)}`);
      }
    }

    // 5. Transport columns from student_transport
    for (const c of transportCols) {
      if (excludedColumns.has(c.Field) || c.Field === 'branch_id' || c.Field === 'status') continue;
      headers.push(stripIdSuffix(c.Field));
    }

    // 6. Hostel columns from student_hostel
    for (const c of hostelCols) {
      if (excludedColumns.has(c.Field) || c.Field === 'branch_id' || c.Field === 'academic_year' || c.Field === 'status') continue;
      if (c.Field === 'room_number') headers.push('hostel_room');
      else headers.push(stripIdSuffix(c.Field));
    }

    // 7. Medical History columns from student_medical_history
    for (const c of medicalCols) {
      if (excludedColumns.has(c.Field) || c.Field === 'branch_id' || c.Field === 'status') continue;
      if (c.Field === 'description') headers.push('medical_description');
      else headers.push(stripIdSuffix(c.Field));
    }

    // 8. Previous School columns from previous_school_address
    for (const c of prevSchoolCols) {
      if (excludedColumns.has(c.Field) || c.Field === 'branch_id') continue;
      if (c.Field === 'school_name') headers.push('previous_school_name');
      else if (c.Field === 'address1') headers.push('prev_school_address_1');
      else if (c.Field === 'address2') headers.push('prev_school_address_2');
      else headers.push(`prev_school_${stripIdSuffix(c.Field)}`);
    }

    return Array.from(new Set(headers));
  }

  /**
   * Save failed records batch so user can download the failed CSV file.
   */
  static saveFailedBatch(schoolId, failedRecords) {
    const batchId = crypto.randomUUID();
    const record = {
      batchId,
      schoolId: Number(schoolId),
      failedRecords,
      createdAt: Date.now(),
    };
    failedBatchesById.set(batchId, record);
    latestFailedBatchBySchool.set(Number(schoolId), record);
    return batchId;
  }

  /**
   * Retrieve failed records batch by batchId or latest for schoolId.
   */
  static getFailedBatch(batchId = null, schoolId = null) {
    if (batchId) {
      const batch = failedBatchesById.get(batchId) || null;
      if (batch && schoolId && batch.schoolId !== Number(schoolId)) {
        return null;
      }
      return batch;
    }
    if (schoolId && latestFailedBatchBySchool.has(Number(schoolId))) {
      return latestFailedBatchBySchool.get(Number(schoolId));
    }
    return null;
  }

  /**
   * Fetch the school's active subscription plan and student limit from the database.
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
        p.max_students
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
   * Count existing active students for the school in student_master.
   */
  static async getCurrentStudentCount(schoolId) {
    const targetSchoolId = parseInt(schoolId, 10);
    const [rows] = await pool.query(
      `SELECT COUNT(DISTINCT COALESCE(NULLIF(LOWER(TRIM(admission_number)), ''), CAST(id AS CHAR))) AS count
       FROM student_master
       WHERE school_id = ? AND status NOT IN (0, 4)`,
      [targetSchoolId]
    );
    return Number(rows[0]?.count || 0);
  }

  /**
   * One-step backend validation of student count against the purchased package limit.
   */
  static async validatePackageStudentLimit(schoolId, uploadedCount) {
    const subscription = await this.getSchoolPackageLimit(schoolId);

    if (!subscription) {
      return {
        allowed: false,
        statusCode: 402,
        code: 'SUBSCRIPTION_REQUIRED',
        message: 'No active subscription found for your school. Please select a subscription plan to continue.',
      };
    }

    const maxLimit = Number(subscription.max_students);
    const currentCount = await this.getCurrentStudentCount(schoolId);
    const totalAfterUpload = currentCount + uploadedCount;

    if (maxLimit > 0 && (uploadedCount > maxLimit || totalAfterUpload > maxLimit)) {
      const remainingLimit = Math.max(0, maxLimit - currentCount);

      const message =
        uploadedCount > maxLimit || currentCount === 0
          ? `Your current package allows a maximum of ${maxLimit} students. You cannot upload ${uploadedCount} students. Please upgrade your package to continue.`
          : `Your current package allows a maximum of ${maxLimit} students. You already have ${currentCount} students and cannot upload ${uploadedCount} students (remaining limit: ${remainingLimit}). Please upgrade your package to continue.`;

      return {
        allowed: false,
        statusCode: 403,
        code: 'STUDENT_QUOTA_EXCEEDED',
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
   * Resolve and validate academic year ID from academic_year_master for the school.
   * Matches against:
   * 1. Raw `academic_year` value in the database (ignoring whitespace/dash formatting and "(current)" suffix)
   * 2. Formatted year range derived from `start_date` and `end_date` (e.g. "2026-2028", "2026 - 2028")
   * 3. Formatted month-year range (e.g. "January 2026 - December 2028")
   * 4. Numeric `id` in `academic_year_master`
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

    // 4. Match 4-digit year input against start year of a range record (e.g. "2026" matching "2026-2027")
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
  static async resolveMasterValue(connection, table, nameColumn, value, schoolId = null, idColumn = 'id', fieldLabel = null) {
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
    sql += ` LIMIT 1`;
    const [rows] = await connection.query(sql, params);
    if (!rows || rows.length === 0) {
      throw new Error(`Invalid ${fieldLabel || nameColumn}: "${trimmed}" does not exist.`);
    }
    return Number(rows[0].id);
  }

  /**
   * Resolve section ID scoped to the student's class_id and school_id.
   */
  static async resolveSectionId(connection, schoolId, classId, value) {
    if (value === undefined || value === null || String(value).trim() === '') return null;
    const trimmed = String(value).trim();
    const lowerTrimmed = trimmed.toLowerCase();
    const noSpaceLower = lowerTrimmed.replace(/\s+/g, '');
    const isNumeric = /^\d+$/.test(trimmed);

    if (classId) {
      let sql = `SELECT id FROM section_master WHERE school_id = ? AND class_id = ? AND (status != 4 OR status IS NULL) AND (${
        isNumeric ? 'id = ? OR ' : ''
      }LOWER(TRIM(section_name)) = ? OR REPLACE(LOWER(TRIM(section_name)), ' ', '') = ?) LIMIT 1`;
      const params = isNumeric
        ? [schoolId, Number(classId), Number(trimmed), lowerTrimmed, noSpaceLower]
        : [schoolId, Number(classId), lowerTrimmed, noSpaceLower];
      const [rows] = await connection.query(sql, params);
      if (rows && rows.length > 0) {
        return Number(rows[0].id);
      }
      throw new Error(`Invalid section: "${trimmed}" does not exist for the selected class.`);
    }

    return await this.resolveMasterValue(connection, 'section_master', 'section_name', value, schoolId, 'id', 'section');
  }

  static getLocalTodayDate() {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  static parseAndValidateDate(rawVal, { fieldLabel = 'Date', allowFuture = true, minYear = 1900, maxDateYMD = null } = {}) {
    if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') {
      return { valid: true, value: null, isEmpty: true };
    }

    const str = String(rawVal).trim();
    if (/^0{4}[-/]0{1,2}[-/]0{1,2}/.test(str)) {
      return { valid: false, isEmpty: false, error: `Invalid ${fieldLabel}: "${str}" is not a valid calendar date.` };
    }

    let year = null;
    let month = null;
    let day = null;

    const ymdMatch = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)?$/);
    const dmyMatch = !ymdMatch
      ? str.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?)?$/)
      : null;

    if (ymdMatch) {
      year = Number(ymdMatch[1]);
      month = Number(ymdMatch[2]);
      day = Number(ymdMatch[3]);
    } else if (dmyMatch) {
      day = Number(dmyMatch[1]);
      month = Number(dmyMatch[2]);
      year = Number(dmyMatch[3]);
    } else {
      return {
        valid: false,
        isEmpty: false,
        error: `Invalid ${fieldLabel}: "${str}" is not a valid calendar date.`,
      };
    }

    if (
      !Number.isInteger(year) ||
      !Number.isInteger(month) ||
      !Number.isInteger(day) ||
      year < minYear ||
      year > 9999 ||
      month < 1 ||
      month > 12 ||
      day < 1
    ) {
      return {
        valid: false,
        isEmpty: false,
        error: `Invalid ${fieldLabel}: "${str}" is not a valid calendar date.`,
      };
    }

    const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    const maxDays = [31, isLeapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
    if (day > maxDays) {
      return {
        valid: false,
        isEmpty: false,
        error: `Invalid ${fieldLabel}: "${str}" is not a valid calendar date.`,
      };
    }

    const normalizedYMD = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

    if (!allowFuture && normalizedYMD > this.getLocalTodayDate()) {
      return {
        valid: false,
        isEmpty: false,
        error: `Invalid ${fieldLabel}: "${str}" cannot be in the future.`,
      };
    }

    if (maxDateYMD && normalizedYMD > maxDateYMD) {
      return {
        valid: false,
        isEmpty: false,
        error: `Invalid ${fieldLabel}: "${str}" cannot be after admission_date.`,
      };
    }

    return { valid: true, isEmpty: false, value: normalizedYMD };
  }

  static validateRollNumberFormat(rollVal) {
    if (rollVal === undefined || rollVal === null || String(rollVal).trim() === '') {
      return { valid: true, isEmpty: true, value: null };
    }
    const trimmed = String(rollVal).trim();
    if (!/^[1-9]\d{0,19}$/.test(trimmed)) {
      return {
        valid: false,
        isEmpty: false,
        error: `Invalid roll_number "${trimmed}". Roll number must be a positive whole number.`,
      };
    }
    return { valid: true, isEmpty: false, value: trimmed };
  }

  /**
   * Check which admission numbers, email addresses, or phone numbers already exist in student_master.
   */
  static async checkExistingDuplicates(schoolId, admissionNumbers = [], emails = [], phones = []) {
    const duplicateAdmissions = new Set();
    const duplicateEmails = new Set();
    const duplicatePhones = new Set();

    if (admissionNumbers.length > 0) {
      const [admRows] = await pool.query(
        `SELECT LOWER(TRIM(admission_number)) AS adm FROM student_master 
         WHERE school_id = ? AND status != 4 AND LOWER(TRIM(admission_number)) IN (?)`,
        [schoolId, admissionNumbers]
      );
      for (const r of admRows) {
        if (r.adm) duplicateAdmissions.add(r.adm);
      }
    }

    if (emails.length > 0) {
      const [emailRows] = await pool.query(
        `SELECT LOWER(TRIM(email_address)) AS email FROM student_master 
         WHERE school_id = ? AND status != 4 AND email_address IS NOT NULL AND TRIM(email_address) != '' AND LOWER(TRIM(email_address)) IN (?)`,
        [schoolId, emails]
      );
      for (const r of emailRows) {
        if (r.email) duplicateEmails.add(r.email);
      }
    }

    if (phones.length > 0) {
      const [phoneRows] = await pool.query(
        `SELECT LOWER(TRIM(primary_contact_number)) AS phone FROM student_master 
         WHERE school_id = ? AND status != 4 AND LOWER(TRIM(primary_contact_number)) IN (?)`,
        [schoolId, phones]
      );
      for (const r of phoneRows) {
        if (r.phone) duplicatePhones.add(r.phone);
      }
    }

    return {
      duplicateAdmissions,
      duplicateEmails,
      duplicatePhones,
    };
  }

  /**
   * Sync Father, Mother, and Guardian records into parent_master, parent_master_address,
   * and student_to_parent (matching StudentModel.syncParents in growvidya_server).
   */
  static async syncParents(connection, studentId, schoolId, branchId, data) {
    let fatherId = null;
    let motherId = null;
    let guardianId = null;

    // 1. Father
    const fInfo = data.father_info || {};
    const fFirst =
      fInfo.father_first_name && String(fInfo.father_first_name).trim()
        ? String(fInfo.father_first_name).trim()
        : null;
    const fLast =
      fInfo.father_last_name && String(fInfo.father_last_name).trim()
        ? String(fInfo.father_last_name).trim()
        : null;
    const fPhone =
      fInfo.father_phone && String(fInfo.father_phone).trim()
        ? String(fInfo.father_phone).trim()
        : null;
    const fEmail =
      fInfo.father_email && String(fInfo.father_email).trim()
        ? String(fInfo.father_email).trim()
        : null;
    const fOcc =
      fInfo.father_occupation && String(fInfo.father_occupation).trim()
        ? String(fInfo.father_occupation).trim()
        : null;

    if (fFirst || fPhone || fEmail) {
      let existingFather = null;
      if (fPhone || fEmail) {
        const [match] = await connection.execute(
          `SELECT id, phone, email, password FROM parent_master
           WHERE school_id = ?
             AND status != 4
             AND (
               (? IS NOT NULL AND TRIM(phone) = ?)
               OR (? IS NOT NULL AND LOWER(TRIM(email)) = LOWER(?))
             )
           LIMIT 1`,
          [schoolId, fPhone, fPhone, fEmail, fEmail]
        );
        if (match && match.length > 0) {
          existingFather = match[0];
        }
      }

      if (existingFather) {
        fatherId = existingFather.id;
        const effectiveFatherPhone =
          fPhone ||
          (existingFather.phone && String(existingFather.phone).trim()
            ? String(existingFather.phone).trim()
            : null);
        const existingHasPassword = Boolean(
          existingFather.password && String(existingFather.password).trim()
        );
        const fatherHashedPassword =
          !existingHasPassword && effectiveFatherPhone
            ? await bcrypt.hash(effectiveFatherPhone, 10)
            : null;

        await connection.execute(
          `UPDATE parent_master
           SET first_name = COALESCE(?, first_name),
               last_name = COALESCE(?, last_name),
               phone = COALESCE(?, phone),
               email = COALESCE(?, email),
               occupation = COALESCE(?, occupation),
               password = COALESCE(NULLIF(TRIM(password), ''), ?)
           WHERE id = ? AND school_id = ?`,
          [fFirst, fLast, fPhone, fEmail, fOcc, fatherHashedPassword, fatherId, schoolId]
        );
      } else {
        const fatherHashedPassword = fPhone ? await bcrypt.hash(fPhone, 10) : null;
        const [fRes] = await connection.execute(
          `INSERT INTO parent_master (school_id, branch_id, first_name, last_name, phone, email, occupation, relation, parent_type, picture, password, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'Father', 1, NULL, ?, 1, NOW())`,
          [schoolId, branchId, fFirst, fLast, fPhone, fEmail, fOcc, fatherHashedPassword]
        );
        fatherId = fRes.insertId;

        const fCountry = await this.resolveMasterValue(connection, 'countries', 'name', fInfo.father_country);
        const fState = await this.resolveMasterValue(connection, 'states', 'state', fInfo.father_state, null, 'id_state');
        const fCity = await this.resolveMasterValue(connection, 'cities', 'name', fInfo.father_city);

        await connection.execute(
          `INSERT INTO parent_master_address (school_id, branch_id, parent_id, parent_type, country, state, city, postal_code, address1, address2, created_at)
           VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, NOW())`,
          [
            schoolId,
            branchId,
            fatherId,
            fCountry,
            fState,
            fCity,
            fInfo.father_postal_code,
            fInfo.father_address_1,
            fInfo.father_address_2,
          ]
        );
      }
    }

    // 2. Mother
    const mInfo = data.mother_info || {};
    const mFirst =
      mInfo.mother_first_name && String(mInfo.mother_first_name).trim()
        ? String(mInfo.mother_first_name).trim()
        : null;
    const mLast =
      mInfo.mother_last_name && String(mInfo.mother_last_name).trim()
        ? String(mInfo.mother_last_name).trim()
        : null;
    const mPhone =
      mInfo.mother_phone && String(mInfo.mother_phone).trim()
        ? String(mInfo.mother_phone).trim()
        : null;
    const mEmail =
      mInfo.mother_email && String(mInfo.mother_email).trim()
        ? String(mInfo.mother_email).trim()
        : null;
    const mOcc =
      mInfo.mother_occupation && String(mInfo.mother_occupation).trim()
        ? String(mInfo.mother_occupation).trim()
        : null;

    if (mFirst || mPhone || mEmail) {
      let existingMother = null;
      if (mPhone || mEmail) {
        const [match] = await connection.execute(
          `SELECT id, phone, email, password FROM parent_master
           WHERE school_id = ?
             AND status != 4
             AND (
               (? IS NOT NULL AND TRIM(phone) = ?)
               OR (? IS NOT NULL AND LOWER(TRIM(email)) = LOWER(?))
             )
           LIMIT 1`,
          [schoolId, mPhone, mPhone, mEmail, mEmail]
        );
        if (match && match.length > 0) {
          existingMother = match[0];
        }
      }

      if (existingMother) {
        motherId = existingMother.id;
        const effectiveMotherPhone =
          mPhone ||
          (existingMother.phone && String(existingMother.phone).trim()
            ? String(existingMother.phone).trim()
            : null);
        const existingHasPassword = Boolean(
          existingMother.password && String(existingMother.password).trim()
        );
        const motherHashedPassword =
          !existingHasPassword && effectiveMotherPhone
            ? await bcrypt.hash(effectiveMotherPhone, 10)
            : null;

        await connection.execute(
          `UPDATE parent_master
           SET first_name = COALESCE(?, first_name),
               last_name = COALESCE(?, last_name),
               phone = COALESCE(?, phone),
               email = COALESCE(?, email),
               occupation = COALESCE(?, occupation),
               password = COALESCE(NULLIF(TRIM(password), ''), ?)
           WHERE id = ? AND school_id = ?`,
          [mFirst, mLast, mPhone, mEmail, mOcc, motherHashedPassword, motherId, schoolId]
        );
      } else {
        const motherHashedPassword = mPhone ? await bcrypt.hash(mPhone, 10) : null;
        const [mRes] = await connection.execute(
          `INSERT INTO parent_master (school_id, branch_id, first_name, last_name, phone, email, occupation, relation, parent_type, picture, password, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'Mother', 2, NULL, ?, 1, NOW())`,
          [schoolId, branchId, mFirst, mLast, mPhone, mEmail, mOcc, motherHashedPassword]
        );
        motherId = mRes.insertId;

        const mCountry = await this.resolveMasterValue(connection, 'countries', 'name', mInfo.mother_country);
        const mState = await this.resolveMasterValue(connection, 'states', 'state', mInfo.mother_state, null, 'id_state');
        const mCity = await this.resolveMasterValue(connection, 'cities', 'name', mInfo.mother_city);

        await connection.execute(
          `INSERT INTO parent_master_address (school_id, branch_id, parent_id, parent_type, country, state, city, postal_code, address1, address2, created_at)
           VALUES (?, ?, ?, 2, ?, ?, ?, ?, ?, ?, NOW())`,
          [
            schoolId,
            branchId,
            motherId,
            mCountry,
            mState,
            mCity,
            mInfo.mother_postal_code,
            mInfo.mother_address_1,
            mInfo.mother_address_2,
          ]
        );
      }
    }

    // 3. Guardian
    const gRel = data.guardian_relation ? String(data.guardian_relation).trim().toLowerCase() : null;
    const ogInfo = data.other_guardian_info || {};
    const ogFirst =
      ogInfo.first_name && String(ogInfo.first_name).trim()
        ? String(ogInfo.first_name).trim()
        : null;
    const ogLast =
      ogInfo.last_name && String(ogInfo.last_name).trim()
        ? String(ogInfo.last_name).trim()
        : null;
    const ogPhone =
      ogInfo.phone && String(ogInfo.phone).trim() ? String(ogInfo.phone).trim() : null;
    const ogEmail =
      ogInfo.email && String(ogInfo.email).trim() ? String(ogInfo.email).trim() : null;
    const ogOcc =
      ogInfo.occupation && String(ogInfo.occupation).trim()
        ? String(ogInfo.occupation).trim()
        : null;
    const ogRel =
      ogInfo.relation && String(ogInfo.relation).trim()
        ? String(ogInfo.relation).trim()
        : null;

    if (gRel === '1' || gRel === 'father') {
      guardianId = fatherId;
    } else if (gRel === '2' || gRel === 'mother') {
      guardianId = motherId;
    } else if (gRel === '3' || gRel === 'other' || gRel === 'others' || ogFirst || ogPhone || ogEmail) {
      if (ogFirst || ogPhone || ogEmail) {
        let existingGuardian = null;
        if (ogPhone || ogEmail) {
          const [match] = await connection.execute(
            `SELECT id, phone, email, password FROM parent_master
             WHERE school_id = ?
               AND status != 4
               AND (
                 (? IS NOT NULL AND TRIM(phone) = ?)
                 OR (? IS NOT NULL AND LOWER(TRIM(email)) = LOWER(?))
               )
             LIMIT 1`,
            [schoolId, ogPhone, ogPhone, ogEmail, ogEmail]
          );
          if (match && match.length > 0) {
            existingGuardian = match[0];
          }
        }

        if (existingGuardian) {
          guardianId = existingGuardian.id;
          const effectiveGuardianPhone =
            ogPhone ||
            (existingGuardian.phone && String(existingGuardian.phone).trim()
              ? String(existingGuardian.phone).trim()
              : null);
          const existingHasPassword = Boolean(
            existingGuardian.password && String(existingGuardian.password).trim()
          );
          const guardianHashedPassword =
            !existingHasPassword && effectiveGuardianPhone
              ? await bcrypt.hash(effectiveGuardianPhone, 10)
              : null;

          await connection.execute(
            `UPDATE parent_master
             SET first_name = COALESCE(?, first_name),
                 last_name = COALESCE(?, last_name),
                 phone = COALESCE(?, phone),
                 email = COALESCE(?, email),
                 occupation = COALESCE(?, occupation),
                 relation = COALESCE(?, relation),
                 password = COALESCE(NULLIF(TRIM(password), ''), ?)
             WHERE id = ? AND school_id = ?`,
            [ogFirst, ogLast, ogPhone, ogEmail, ogOcc, ogRel, guardianHashedPassword, guardianId, schoolId]
          );
        } else {
          const guardianHashedPassword = ogPhone ? await bcrypt.hash(ogPhone, 10) : null;
          const [gRes] = await connection.execute(
            `INSERT INTO parent_master (school_id, branch_id, first_name, last_name, phone, email, occupation, relation, parent_type, password, status, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 3, ?, 1, NOW())`,
            [
              schoolId,
              branchId,
              ogFirst,
              ogLast,
              ogPhone,
              ogEmail,
              ogOcc,
              ogRel,
              guardianHashedPassword,
            ]
          );
          guardianId = gRes.insertId;
        }
      }
    }

    if (!guardianId) {
      guardianId = fatherId || motherId || null;
    }

    // 4. Link in student_to_parent
    if (fatherId || motherId || guardianId) {
      await connection.execute(
        `INSERT INTO student_to_parent (school_id, branch_id, student_id, father_id, mother_id, guardian_id, status)
         VALUES (?, ?, ?, ?, ?, ?, 1)`,
        [schoolId, branchId ? Number(branchId) : null, studentId, fatherId, motherId, guardianId]
      );
    }
  }

  /**
   * Sync Current and Permanent Student Addresses into student_address.
   */
  static async syncAddresses(connection, studentId, schoolId, branchId, data) {
    const cAddr = data.current_address || {};
    const pAddr = data.permanent_address || {};
    const samePerm = data.same_permanent === 1 || data.same_permanent === '1' || data.same_permanent === true ? 1 : 0;

    const cCountry = await this.resolveMasterValue(connection, 'countries', 'name', cAddr.current_country);
    const cState = await this.resolveMasterValue(connection, 'states', 'state', cAddr.current_state, null, 'id_state');
    const cCity = await this.resolveMasterValue(connection, 'cities', 'name', cAddr.current_city);
    const cPostal = cAddr.current_postal_code;
    const cAddr1 = cAddr.current_address_1;
    const cAddr2 = cAddr.current_address_2;

    if (cCountry || cState || cCity || cAddr1 || cPostal) {
      if (!cCountry || !cState || !cCity || !cPostal || !cAddr1) {
        throw new Error(
          'All required current address fields (current_country, current_state, current_city, current_postal_code, current_address_1) must be provided.'
        );
      }
      await connection.execute(
        `INSERT INTO student_address (school_id, branch_id, student_id, address_type, same_permanent, country, state, city, postal_code, address1, address2, created_at)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, NOW())`,
        [schoolId, branchId ? Number(branchId) : null, studentId, samePerm, cCountry, cState, cCity, cPostal, cAddr1, cAddr2 || '']
      );
    }

    if (samePerm) {
      if (cCountry || cState || cCity || cAddr1 || cPostal) {
        await connection.execute(
          `INSERT INTO student_address (school_id, branch_id, student_id, address_type, same_permanent, country, state, city, postal_code, address1, address2, created_at)
           VALUES (?, ?, ?, 2, 1, ?, ?, ?, ?, ?, ?, NOW())`,
          [schoolId, branchId ? Number(branchId) : null, studentId, cCountry, cState, cCity, cPostal, cAddr1, cAddr2 || '']
        );
      }
    } else {
      const pCountry = await this.resolveMasterValue(connection, 'countries', 'name', pAddr.permanent_country);
      const pState = await this.resolveMasterValue(connection, 'states', 'state', pAddr.permanent_state, null, 'id_state');
      const pCity = await this.resolveMasterValue(connection, 'cities', 'name', pAddr.permanent_city);
      const pPostal = pAddr.permanent_postal_code;
      const pAddr1 = pAddr.permanent_address_1;
      const pAddr2 = pAddr.permanent_address_2;

      const hasAnyPermOrExplicitZero =
        data.same_permanent === 0 ||
        data.same_permanent === '0' ||
        data.same_permanent === false ||
        pCountry ||
        pState ||
        pCity ||
        pPostal ||
        pAddr1 ||
        pAddr2;

      if (hasAnyPermOrExplicitZero) {
        if (!pCountry || !pState || !pCity || !pPostal || !pAddr1) {
          throw new Error(
            'All required permanent address fields (permanent_country, permanent_state, permanent_city, permanent_postal_code, permanent_address_1) must be provided when same_permanent is 0.'
          );
        }
        await connection.execute(
          `INSERT INTO student_address (school_id, branch_id, student_id, address_type, same_permanent, country, state, city, postal_code, address1, address2, created_at)
           VALUES (?, ?, ?, 2, 0, ?, ?, ?, ?, ?, ?, NOW())`,
          [schoolId, branchId ? Number(branchId) : null, studentId, pCountry, pState, pCity, pPostal, pAddr1, pAddr2 || '']
        );
      }
    }
  }

  /**
   * Insert a single validated student record inside its own transaction.
   */
  static async insertSingleStudent(connection, schoolId, data) {
    await connection.beginTransaction();

    try {
      const branchId =
        data._resolvedBranchId !== undefined
          ? data._resolvedBranchId
          : await this.resolveBranchId(schoolId, data.branch_id, connection);

      if (!data.academic_year || !String(data.academic_year).trim()) {
        throw new Error('Academic year (academic_year) is required.');
      }
      const academicYear = await this.resolveAcademicYearId(connection, schoolId, branchId, data.academic_year);
      const classId = await this.resolveMasterValue(connection, 'class_master', 'class_name', data.class_id, schoolId);
      const sectionId = await this.resolveSectionId(connection, schoolId, classId, data.section_id);
      const genderId = await this.resolveMasterValue(connection, 'gender_master', 'gender', data.gender);
      const bloodGroupId = await this.resolveMasterValue(connection, 'blood_group_master', 'blood_group', data.blood_group);
      const houseId = await this.resolveMasterValue(connection, 'house_master', 'house_name', data.house, schoolId);
      const religionId = await this.resolveMasterValue(connection, 'religion_master', 'religion', data.religion, schoolId);
      const categoryId = await this.resolveMasterValue(connection, 'student_category_master', 'category', data.category, schoolId);
      const motherTongueId = await this.resolveMasterValue(connection, 'mother_tongue_master', 'mother_tongue', data.mother_tongue, schoolId);

      const admDateCheck = this.parseAndValidateDate(data.admission_date, {
        fieldLabel: 'admission_date',
        allowFuture: true,
        minYear: 1900,
      });
      if (!admDateCheck.valid) {
        throw new Error(admDateCheck.error);
      }
      const normalizedAdmissionDate = admDateCheck.value || this.getLocalTodayDate();

      const dobCheck = this.parseAndValidateDate(data.date_of_birth, {
        fieldLabel: 'date_of_birth',
        allowFuture: false,
        minYear: 1900,
        maxDateYMD: normalizedAdmissionDate,
      });
      if (!dobCheck.valid) {
        throw new Error(dobCheck.error);
      }
      const normalizedDob = dobCheck.value || null;

      let normalizedRollNumber = null;
      if (data.roll_number !== undefined && data.roll_number !== null && String(data.roll_number).trim() !== '') {
        const rollCheck = this.validateRollNumberFormat(data.roll_number);
        if (!rollCheck.valid) {
          throw new Error(rollCheck.error);
        }
        normalizedRollNumber = rollCheck.value;

        let dupRollSql = `SELECT id FROM student_master WHERE school_id = ? AND class = ? AND TRIM(LEADING '0' FROM LOWER(TRIM(roll_number))) = LOWER(?) AND status = 1`;
        const dupRollParams = [schoolId, classId, normalizedRollNumber];
        if (sectionId) {
          dupRollSql += ` AND section = ?`;
          dupRollParams.push(sectionId);
        }
        if (academicYear) {
          dupRollSql += ` AND academic_year = ?`;
          dupRollParams.push(academicYear);
        }
        if (branchId) {
          dupRollSql += ` AND (branch_id = ? OR branch_id IS NULL)`;
          dupRollParams.push(branchId);
        }
        dupRollSql += ` LIMIT 1`;
        const [dupRollRows] = await connection.query(dupRollSql, dupRollParams);
        if (dupRollRows.length > 0) {
          throw new Error(`Roll number "${normalizedRollNumber}" already exists in the selected class and section.`);
        }
      }

      const trimmedEmail =
        data.email_address && String(data.email_address).trim() ? String(data.email_address).trim() : null;
      const trimmedPhone =
        data.primary_contact_number && String(data.primary_contact_number).trim()
          ? String(data.primary_contact_number).trim()
          : null;

      if (trimmedEmail) {
        const [emailRows] = await connection.query(
          'SELECT id FROM student_master WHERE school_id = ? AND status != 4 AND LOWER(TRIM(email_address)) = LOWER(TRIM(?)) LIMIT 1',
          [schoolId, trimmedEmail]
        );
        if (emailRows.length > 0) {
          throw new Error(`Email address "${trimmedEmail}" already exists in the system.`);
        }
      }

      if (trimmedPhone) {
        const [phoneRows] = await connection.query(
          'SELECT id FROM student_master WHERE school_id = ? AND status != 4 AND LOWER(TRIM(primary_contact_number)) = LOWER(TRIM(?)) LIMIT 1',
          [schoolId, trimmedPhone]
        );
        if (phoneRows.length > 0) {
          throw new Error(`Primary contact number "${trimmedPhone}" already exists in the system.`);
        }
      }

      let defaultPlainPassword = null;
      if (data.password && String(data.password).trim()) {
        defaultPlainPassword = String(data.password).trim();
      } else if (normalizedDob) {
        defaultPlainPassword = normalizedDob;
      } else if (trimmedPhone) {
        defaultPlainPassword = trimmedPhone;
      }
      const studentHashedPassword = defaultPlainPassword
        ? await bcrypt.hash(defaultPlainPassword, 10)
        : null;

      const sql = `
        INSERT INTO student_master (
          school_id, branch_id, academic_year, admission_number, admission_date, roll_number,
          first_name, last_name, class, section, gender, date_of_birth,
          password, primary_contact_number, email_address, blood_group, house, religion, category,
          caste, mother_tongue, language_known, status, picture
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `;

      const [result] = await connection.execute(sql, [
        schoolId,
        branchId,
        academicYear,
        data.admission_number,
        normalizedAdmissionDate,
        normalizedRollNumber,
        data.first_name,
        data.last_name,
        classId,
        sectionId,
        genderId,
        normalizedDob,
        studentHashedPassword,
        trimmedPhone,
        trimmedEmail,
        bloodGroupId,
        houseId,
        religionId,
        categoryId,
        data.caste,
        motherTongueId,
        data.language_known,
        1,
        null,
      ]);

      const studentId = result.insertId;

      // Auto-allocate matching active published fee structures for newly CSV-imported active students
      if (studentId && classId) {
        try {
          let effectiveYearId = academicYear ? Number(academicYear) || null : null;
          if (!effectiveYearId) {
            const [yrRows] = await connection.query(
              `SELECT id FROM academic_year_master WHERE school_id = ? AND is_current = 1 AND status = 1 ORDER BY id DESC LIMIT 1`,
              [schoolId]
            );
            effectiveYearId = yrRows?.[0]?.id ? Number(yrRows[0].id) : null;
          }

          let fsSql = `
            SELECT id, branch_id, class_id, section_id, academic_year_id, allow_partial_payment
            FROM fee_structures
            WHERE school_id = ? AND status = 1 AND is_published = 1
          `;
          const fsParams = [schoolId];
          if (branchId) {
            fsSql += ` AND (branch_id = ? OR branch_id IS NULL)`;
            fsParams.push(Number(branchId));
          }
          if (effectiveYearId) {
            fsSql += ` AND (academic_year_id = ? OR academic_year_id IS NULL)`;
            fsParams.push(effectiveYearId);
          }

          const [matchingStructures] = await connection.query(fsSql, fsParams);
          const cleanClassStr = String(classId).trim();
          const cleanSecStr = sectionId ? String(sectionId).trim() : '';

          for (const fs of matchingStructures || []) {
            const classTokens = String(fs.class_id || '').split(',').map((c) => c.trim()).filter(Boolean);
            if (!classTokens.includes(cleanClassStr)) continue;

            const secTokens = String(fs.section_id || '').split(',').map((s) => s.trim()).filter(Boolean);
            if (secTokens.length > 0 && (!cleanSecStr || !secTokens.includes(cleanSecStr))) continue;

            const targetYearId = fs.academic_year_id ? Number(fs.academic_year_id) : effectiveYearId;
            const [existingAlloc] = await connection.query(
              `SELECT id FROM student_fee_allocations
               WHERE school_id = ? AND student_id = ? AND fee_structure_id = ?
                 AND (academic_year_id = ? OR (? IS NULL AND academic_year_id IS NULL))
               LIMIT 1`,
              [schoolId, studentId, fs.id, targetYearId, targetYearId]
            );
            if (!existingAlloc || existingAlloc.length === 0) {
              await connection.query(
                `INSERT INTO student_fee_allocations (
                   school_id, branch_id, student_id, fee_structure_id, academic_year_id,
                   assigned_date, status, allow_partial_payment, created_at
                 ) VALUES (?, ?, ?, ?, ?, CURDATE(), 1, ?, NOW())`,
                [
                  schoolId,
                  branchId ? Number(branchId) : (fs.branch_id ? Number(fs.branch_id) : null),
                  studentId,
                  fs.id,
                  targetYearId,
                  Number(fs.allow_partial_payment) === 1 ? 1 : 0,
                ]
              );
            }
          }
        } catch (feeCsvErr) {
          console.warn('[StudentCsvModel] Auto fee allocation warning:', feeCsvErr.message);
        }
      }

      if (data.transport_required === '1' && data.transport_info && data.transport_info.route) {
        const routeId = await this.resolveMasterValue(
          connection,
          'trans_route_master',
          'transport_route',
          data.transport_info.route,
          schoolId
        );
        const vehicleId = await this.resolveMasterValue(
          connection,
          'bus_master',
          'number_plate',
          data.transport_info.vehicle_number,
          schoolId
        );
        await connection.execute(
          `INSERT INTO student_transport (school_id, branch_id, student_id, route, vehicle_number, pickup_point, drop_point, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
          [
            schoolId,
            branchId,
            studentId,
            routeId,
            vehicleId,
            data.transport_info.pickup_point,
            data.transport_info.drop_point,
          ]
        );
      }

      if (data.hostel_required === '1' && data.hostel_info && data.hostel_info.hostel_name) {
        const hostelNameId = await this.resolveMasterValue(
          connection,
          'hostel_name_master',
          'hostel_name',
          data.hostel_info.hostel_name,
          schoolId
        );
        const hostelRoomId = await this.resolveMasterValue(
          connection,
          'hostel_room_master',
          'room_number',
          data.hostel_info.hostel_room,
          schoolId
        );
        await connection.execute(
          `INSERT INTO student_hostel (school_id, branch_id, student_id, hostel_name, room_number, academic_year, status)
           VALUES (?, ?, ?, ?, ?, ?, 1)`,
          [
            schoolId,
            branchId,
            studentId,
            hostelNameId,
            hostelRoomId,
            academicYear,
          ]
        );
      }

      if (data.medical_history && Array.isArray(data.medical_history) && data.medical_history.length > 0) {
        for (const med of data.medical_history) {
          let medTime = null;
          if (med.medical_time) {
            const str = String(med.medical_time).trim();
            const dmy = str.match(/^(\d{1,2})[\-/](\d{1,2})[\-/](\d{4})/);
            const ymd = str.match(/^(\d{4})[\-/](\d{1,2})[\-/](\d{1,2})/);
            if (dmy) {
              medTime = `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')} 00:00:00`;
            } else if (ymd) {
              medTime = `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')} 00:00:00`;
            }
          }
          await connection.execute(
            `INSERT INTO student_medical_history (school_id, branch_id, student_id, medical_condition, description, medical_time, is_informed, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
            [
              schoolId,
              branchId,
              studentId,
              med.medical_condition,
              med.description,
              medTime,
              med.is_informed ? 1 : 0,
            ]
          );
        }
      }

      const prevSchool = data.previous_school_info;
      if (prevSchool && prevSchool.previous_school_name) {
        const psCountry = await this.resolveMasterValue(connection, 'countries', 'name', prevSchool.prev_school_country);
        const psState = await this.resolveMasterValue(connection, 'states', 'state', prevSchool.prev_school_state, null, 'id_state');
        const psCity = await this.resolveMasterValue(connection, 'cities', 'name', prevSchool.prev_school_city);

        await connection.execute(
          `INSERT INTO previous_school_address (school_id, branch_id, student_id, school_name, address1, address2, country, state, city, postal_code)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            schoolId,
            branchId,
            studentId,
            prevSchool.previous_school_name,
            prevSchool.prev_school_address_1,
            prevSchool.prev_school_address_2,
            psCountry,
            psState,
            psCity,
            prevSchool.prev_school_postal_code,
          ]
        );
      }

      await this.syncParents(connection, studentId, schoolId, branchId, data);
      await this.syncAddresses(connection, studentId, schoolId, branchId, data);

      await connection.commit();
      return studentId;
    } catch (error) {
      await connection.rollback();
      throw error;
    }
  }

  /**
   * Process and insert student rows, tracking successfully uploaded records
   * and collecting failed records with their specific failure_reason.
   */
  static async processAndInsertStudents(schoolId, rows) {
    const allAdmissionNumbers = rows
      .map((r) => (r.admission_number ? String(r.admission_number).trim().toLowerCase() : ''))
      .filter(Boolean);
    const allEmails = rows
      .map((r) => (r.email_address ? String(r.email_address).trim().toLowerCase() : ''))
      .filter(Boolean);
    const allPhones = rows
      .map((r) => (r.primary_contact_number ? String(r.primary_contact_number).trim().toLowerCase() : ''))
      .filter(Boolean);

    const { duplicateAdmissions, duplicateEmails, duplicatePhones } = await this.checkExistingDuplicates(
      schoolId,
      allAdmissionNumbers,
      allEmails,
      allPhones
    );

    const seenAdmissions = new Set();
    const seenEmails = new Set();
    const seenPhones = new Set();
    const seenRollKeys = new Set();
    const insertedIds = [];
    const failedRecords = [];

    const connection = await pool.getConnection();

    try {
      for (const row of rows) {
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

        if (!row.first_name) {
          reasons.push('First name (first_name) is required.');
        }
        if (!row.class_id) {
          reasons.push('Class (class) is required.');
        }
        if (!row.academic_year) {
          reasons.push('Academic year (academic_year) is required.');
        }

        const rawAdmDateInput = row._flatRow?.admission_date || row.admission_date;
        const admDateCheck = this.parseAndValidateDate(rawAdmDateInput, {
          fieldLabel: 'admission_date',
          allowFuture: true,
          minYear: 1900,
        });
        if (!admDateCheck.valid) {
          reasons.push(admDateCheck.error);
        } else if (admDateCheck.value) {
          row.admission_date = admDateCheck.value;
        }

        const rawDobInput = row._flatRow?.date_of_birth || row._flatRow?.dob || row.date_of_birth;
        const dobCheck = this.parseAndValidateDate(rawDobInput, {
          fieldLabel: 'date_of_birth',
          allowFuture: false,
          minYear: 1900,
          maxDateYMD: admDateCheck.valid ? admDateCheck.value : null,
        });
        if (!dobCheck.valid) {
          reasons.push(dobCheck.error);
        } else if (dobCheck.value) {
          row.date_of_birth = dobCheck.value;
        }

        const rollCheck = this.validateRollNumberFormat(row.roll_number);
        if (!rollCheck.valid) {
          reasons.push(rollCheck.error);
        } else if (rollCheck.value) {
          row.roll_number = rollCheck.value;
        }

        const lowerAdm = row.admission_number ? String(row.admission_number).trim().toLowerCase() : '';
        if (lowerAdm) {
          if (duplicateAdmissions.has(lowerAdm)) {
            reasons.push(`Admission number "${row.admission_number}" already exists in the system.`);
          } else if (seenAdmissions.has(lowerAdm)) {
            reasons.push(`Duplicate admission number "${row.admission_number}" in uploaded file.`);
          }
          seenAdmissions.add(lowerAdm);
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
        let resolvedYearId = null;
        if (row.academic_year) {
          resolvedYearId = await tryResolve(() =>
            this.resolveAcademicYearId(connection, schoolId, resolvedBranchId, row.academic_year)
          );
        }
        let resolvedClassId = null;
        if (row.class_id) {
          resolvedClassId = await tryResolve(() =>
            this.resolveMasterValue(connection, 'class_master', 'class_name', row.class_id, schoolId, 'id', 'class')
          );
        }
        let resolvedSectionId = null;
        if (row.section_id) {
          resolvedSectionId = await tryResolve(() =>
            this.resolveSectionId(connection, schoolId, resolvedClassId, row.section_id)
          );
        }

        if (rollCheck.valid && rollCheck.value && resolvedClassId) {
          const rollKey = `${resolvedBranchId || 0}_${resolvedYearId || 0}_${resolvedClassId}_${resolvedSectionId || 0}_${rollCheck.value}`;
          if (seenRollKeys.has(rollKey)) {
            reasons.push(`Duplicate roll number "${rollCheck.value}" in uploaded file for the same class and section.`);
          } else {
            seenRollKeys.add(rollKey);
            let dupRollSql = `SELECT id FROM student_master WHERE school_id = ? AND class = ? AND TRIM(LEADING '0' FROM LOWER(TRIM(roll_number))) = LOWER(?) AND status = 1`;
            const dupRollParams = [schoolId, resolvedClassId, rollCheck.value];
            if (resolvedSectionId) {
              dupRollSql += ` AND section = ?`;
              dupRollParams.push(resolvedSectionId);
            }
            if (resolvedYearId) {
              dupRollSql += ` AND academic_year = ?`;
              dupRollParams.push(resolvedYearId);
            }
            if (resolvedBranchId) {
              dupRollSql += ` AND (branch_id = ? OR branch_id IS NULL)`;
              dupRollParams.push(resolvedBranchId);
            }
            dupRollSql += ` LIMIT 1`;
            const [dupRollRows] = await connection.query(dupRollSql, dupRollParams);
            if (dupRollRows.length > 0) {
              reasons.push(`Roll number "${rollCheck.value}" already exists in the selected class and section.`);
            }
          }
        }
        if (row.gender) {
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'gender_master', 'gender', row.gender, null, 'id', 'gender')
          );
        }
        if (row.blood_group) {
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'blood_group_master', 'blood_group', row.blood_group, null, 'id', 'blood_group')
          );
        }
        if (row.house) {
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'house_master', 'house_name', row.house, schoolId, 'id', 'house')
          );
        }
        if (row.religion) {
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'religion_master', 'religion', row.religion, schoolId, 'id', 'religion')
          );
        }
        if (row.category) {
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'student_category_master', 'category', row.category, schoolId, 'id', 'category')
          );
        }
        if (row.mother_tongue) {
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'mother_tongue_master', 'mother_tongue', row.mother_tongue, schoolId, 'id', 'mother_tongue')
          );
        }

        if (row.transport_required === '1' && row.transport_info && row.transport_info.route) {
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'trans_route_master', 'transport_route', row.transport_info.route, schoolId, 'id', 'route')
          );
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'bus_master', 'number_plate', row.transport_info.vehicle_number, schoolId, 'id', 'vehicle_number')
          );
        }

        if (row.hostel_required === '1' && row.hostel_info && row.hostel_info.hostel_name) {
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'hostel_name_master', 'hostel_name', row.hostel_info.hostel_name, schoolId, 'id', 'hostel_name')
          );
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'hostel_room_master', 'room_number', row.hostel_info.hostel_room, schoolId, 'id', 'hostel_room')
          );
        }

        const prevSchool = row.previous_school_info;
        if (prevSchool && prevSchool.previous_school_name) {
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'countries', 'name', prevSchool.prev_school_country, null, 'id', 'prev_school_country')
          );
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'states', 'state', prevSchool.prev_school_state, null, 'id_state', 'prev_school_state')
          );
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'cities', 'name', prevSchool.prev_school_city, null, 'id', 'prev_school_city')
          );
        }

        const fInfo = row.father_info || {};
        if (fInfo.father_first_name || fInfo.father_phone || fInfo.father_email) {
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'countries', 'name', fInfo.father_country, null, 'id', 'father_country')
          );
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'states', 'state', fInfo.father_state, null, 'id_state', 'father_state')
          );
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'cities', 'name', fInfo.father_city, null, 'id', 'father_city')
          );
        }

        const mInfo = row.mother_info || {};
        if (mInfo.mother_first_name || mInfo.mother_phone || mInfo.mother_email) {
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'countries', 'name', mInfo.mother_country, null, 'id', 'mother_country')
          );
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'states', 'state', mInfo.mother_state, null, 'id_state', 'mother_state')
          );
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'cities', 'name', mInfo.mother_city, null, 'id', 'mother_city')
          );
        }

        const cAddr = row.current_address || {};
        const pAddr = row.permanent_address || {};
        const samePerm =
          row.same_permanent === 1 || row.same_permanent === '1' || row.same_permanent === true ? 1 : 0;

        await tryResolve(() =>
          this.resolveMasterValue(connection, 'countries', 'name', cAddr.current_country, null, 'id', 'current_country')
        );
        await tryResolve(() =>
          this.resolveMasterValue(connection, 'states', 'state', cAddr.current_state, null, 'id_state', 'current_state')
        );
        await tryResolve(() =>
          this.resolveMasterValue(connection, 'cities', 'name', cAddr.current_city, null, 'id', 'current_city')
        );

        const hasAnyCurrentAddr = Boolean(
          cAddr.current_country ||
            cAddr.current_state ||
            cAddr.current_city ||
            cAddr.current_address_1 ||
            cAddr.current_postal_code
        );
        if (
          hasAnyCurrentAddr &&
          (!cAddr.current_country ||
            !cAddr.current_state ||
            !cAddr.current_city ||
            !cAddr.current_postal_code ||
            !cAddr.current_address_1)
        ) {
          reasons.push(
            'All required current address fields (current_country, current_state, current_city, current_postal_code, current_address_1) must be provided.'
          );
        }

        if (!samePerm) {
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'countries', 'name', pAddr.permanent_country, null, 'id', 'permanent_country')
          );
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'states', 'state', pAddr.permanent_state, null, 'id_state', 'permanent_state')
          );
          await tryResolve(() =>
            this.resolveMasterValue(connection, 'cities', 'name', pAddr.permanent_city, null, 'id', 'permanent_city')
          );

          const hasAnyPermOrExplicitZero =
            row.same_permanent === 0 ||
            row.same_permanent === '0' ||
            row.same_permanent === false ||
            pAddr.permanent_country ||
            pAddr.permanent_state ||
            pAddr.permanent_city ||
            pAddr.permanent_postal_code ||
            pAddr.permanent_address_1 ||
            pAddr.permanent_address_2;

          if (
            hasAnyPermOrExplicitZero &&
            (!pAddr.permanent_country ||
              !pAddr.permanent_state ||
              !pAddr.permanent_city ||
              !pAddr.permanent_postal_code ||
              !pAddr.permanent_address_1)
          ) {
            reasons.push(
              'All required permanent address fields (permanent_country, permanent_state, permanent_city, permanent_postal_code, permanent_address_1) must be provided when same_permanent is 0.'
            );
          }
        }

        if (reasons.length > 0) {
          failedRecords.push({
            row_number: row._rowNumber,
            admission_number: row.admission_number,
            first_name: row.first_name,
            last_name: row.last_name,
            email_address: row.email_address,
            primary_contact_number: row.primary_contact_number,
            failure_reason: reasons.join(' '),
            student_data: row._flatRow,
          });
          continue;
        }

        try {
          row._resolvedBranchId = resolvedBranchId;
          const newStudentId = await this.insertSingleStudent(connection, schoolId, row);
          insertedIds.push(newStudentId);
        } catch (dbErr) {
          failedRecords.push({
            row_number: row._rowNumber,
            admission_number: row.admission_number,
            first_name: row.first_name,
            last_name: row.last_name,
            email_address: row.email_address,
            primary_contact_number: row.primary_contact_number,
            failure_reason: dbErr.message,
            student_data: row._flatRow,
          });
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
      totalStudents: rows.length,
      successfullyUploaded: insertedIds.length,
      remainingFailed: failedRecords.length,
      studentIds: insertedIds,
      failedRecords,
      failedBatchId,
    };
  }
}

module.exports = StudentCsvModel;
