const jwt = require('jsonwebtoken');
const ApiResponse = require('../utils/api.response');
const { pool } = require('../config/db.config');

/**
 * Shared-Secret JWT Authentication Middleware for Bulk CSV Server.
 * Strictly allows ONLY active School Admin / Staff portal sessions (`AdminPortal`)
 * and rejects Student, Parent, Teacher, SaaS Admin, or non-session tokens.
 */
async function authMiddleware(req, res, next) {
  try {
    let token = null;

    // 1. Check Authorization header
    const authHeader = req.headers.authorization || req.headers.Authorization;
    if (authHeader && typeof authHeader === 'string') {
      const trimmed = authHeader.trim();
      if (/^bearer\s+/i.test(trimmed)) {
        token = trimmed.replace(/^bearer\s+/i, '').trim();
      } else {
        token = trimmed;
      }
    }
    // 2. Check custom token headers or read-only query parameter (for file downloads)
    else if (req.headers['x-access-token'] || req.headers.token) {
      token = String(req.headers['x-access-token'] || req.headers.token).trim();
    } else if (req.query?.token && (req.method === 'GET' || req.method === 'HEAD')) {
      token = String(req.query.token).trim();
    }
    // 3. Check Admin cookies from GrowVidya client
    else if (req.cookies || req.signedCookies) {
      const getCookie = (name) => (name ? req.cookies?.[name] || req.signedCookies?.[name] : null);
      token =
        getCookie('growvidya_admin_session') ||
        getCookie(process.env.COOKIE_NAME) ||
        getCookie('token') ||
        getCookie('session_token') ||
        null;
    }

    if (!token) {
      return ApiResponse.error(
        res,
        'Access denied. Authentication required. Please provide a valid Bearer token or session.',
        null,
        401
      );
    }

    let decoded = null;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (_) {
      decoded = null;
    }

    // Reject invalid tokens or non-session tokens (password_reset, handover, email_verified)
    if (!decoded || decoded.purpose || decoded.type === 'onboarding_handover') {
      return ApiResponse.error(res, 'Invalid or expired authentication token.', null, 401);
    }

    // Strictly enforce School Admin/Staff portal — block Student, Parent, Teacher, SaaS Admin, Device JWTs
    const portalType = String(decoded.portalType || '');
    const roleLower = String(decoded.roleName || decoded.role_name || decoded.role || '').toLowerCase();
    const isNonAdminPortal =
      ['StudentPortal', 'ParentPortal', 'TeacherPortal', 'SaaSAdminPortal', 'AttendanceDevice'].includes(portalType) ||
      ['student', 'parent', 'teacher'].includes(roleLower) ||
      Boolean(decoded.studentId || decoded.parentId || decoded.teacherId);

    if (isNonAdminPortal) {
      return ApiResponse.error(
        res,
        'Forbidden. Bulk CSV import/export requires School Administrator credentials.',
        null,
        403
      );
    }

    req.user = decoded;

    if (req.user.schoolId && !req.user.school_id) {
      req.user.school_id = req.user.schoolId;
    } else if (req.user.school_id && !req.user.schoolId) {
      req.user.schoolId = req.user.school_id;
    }

    if (req.user.userId && !req.user.id) {
      req.user.id = req.user.userId;
    } else if (req.user.id && !req.user.userId) {
      req.user.userId = req.user.id;
    }

    if (!req.user.schoolId || !req.user.id) {
      return ApiResponse.error(res, 'School and administrator user context required in authentication token.', null, 401);
    }

    // Verify school exists and is active in database
    const [schoolRows] = await pool.query(
      'SELECT status FROM school_master WHERE id = ? AND status != 4 LIMIT 1',
      [req.user.schoolId]
    );
    if (schoolRows.length === 0) {
      return ApiResponse.error(res, 'School account not found.', null, 404);
    }
    if (Number(schoolRows[0].status) !== 1) {
      return ApiResponse.error(
        res,
        'Your school account is inactive. Access is disabled until reactivated.',
        null,
        403
      );
    }

    // Verify admin user record is active in database and load live admin_type / role / branch
    const [userRows] = await pool.query(
      'SELECT id, school_id, branch_id, role, admin_type, status FROM user_master WHERE id = ? AND school_id = ? LIMIT 1',
      [req.user.id, req.user.schoolId]
    );
    if (userRows.length === 0 || Number(userRows[0].status) !== 1) {
      return ApiResponse.error(
        res,
        'Your administrator account is inactive or not found.',
        null,
        403
      );
    }

    const dbUser = userRows[0];
    req.user.adminType = Number(dbUser.admin_type);
    req.user.admin_type = Number(dbUser.admin_type);
    req.user.isSuperAdmin = Number(dbUser.admin_type) === 1;
    req.user.roleId = Number(dbUser.role) || null;
    if (!req.user.isSuperAdmin) {
      req.user.branchId = dbUser.branch_id || null;
      req.user.branch_id = dbUser.branch_id || null;
    }

    return next();
  } catch (error) {
    return next(error);
  }
}

/**
 * RBAC permission middleware for CSV bulk endpoints.
 * School Super Admins (admin_type = 1) pass automatically; Staff roles must have at least one
 * of the required module action permissions in the `permission` table.
 */
function requireCsvPermission(moduleKey, actionOrActions = 'add') {
  const columnMap = {
    view: 'view_access',
    add: 'add_access',
    edit: 'edit_access',
    delete: 'delete_access',
  };
  const requestedActions = (Array.isArray(actionOrActions) ? actionOrActions : [actionOrActions])
    .map((a) => String(a || '').toLowerCase())
    .filter((a) => Boolean(columnMap[a]));
  const columns =
    requestedActions.length > 0
      ? Array.from(new Set(requestedActions.map((a) => columnMap[a])))
      : ['add_access'];
  const actionsLabel = requestedActions.length > 0 ? requestedActions.join(' or ') : 'add';

  return async (req, res, next) => {
    try {
      if (!req.user) {
        return ApiResponse.error(res, 'Unauthorized access.', null, 401);
      }
      if (req.user.isSuperAdmin || Number(req.user.adminType) === 1) {
        return next();
      }
      const roleId = Number(req.user.roleId || req.user.role_id);
      if (!roleId) {
        return ApiResponse.error(res, `Forbidden. No role assigned for ${moduleKey}.`, null, 403);
      }
      const [rows] = await pool.query(
        `SELECT ${columns.join(', ')} FROM permission WHERE role_id = ? AND module = ? LIMIT 1`,
        [roleId, moduleKey]
      );
      const allowed =
        rows.length > 0 && columns.some((col) => Number(rows[0][col]) === 1);
      if (!allowed) {
        return ApiResponse.error(
          res,
          `Forbidden. You do not have permission to ${actionsLabel} in ${moduleKey}.`,
          null,
          403
        );
      }
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

/**
 * Shared-Secret JWT Authentication Middleware for Teacher & Admin Assignment Excel endpoints.
 * Allows active Teacher (`TeacherPortal`) or School Admin/Staff (`AdminPortal`) sessions
 * and strictly rejects Student, Parent, SaaS Admin, AttendanceDevice, or non-session tokens.
 */
async function teacherOrAdminAuthMiddleware(req, res, next) {
  try {
    let token = null;

    const authHeader = req.headers.authorization || req.headers.Authorization;
    if (authHeader && typeof authHeader === 'string') {
      const trimmed = authHeader.trim();
      token = /^bearer\s+/i.test(trimmed) ? trimmed.replace(/^bearer\s+/i, '').trim() : trimmed;
    } else if (req.headers['x-access-token'] || req.headers.token) {
      token = String(req.headers['x-access-token'] || req.headers.token).trim();
    } else if (req.query?.token && (req.method === 'GET' || req.method === 'HEAD')) {
      token = String(req.query.token).trim();
    } else if (req.cookies || req.signedCookies) {
      const getCookie = (name) => (name ? req.cookies?.[name] || req.signedCookies?.[name] : null);
      token =
        getCookie('growvidya_teacher_session') ||
        getCookie('growvidya_admin_session') ||
        getCookie(process.env.COOKIE_NAME) ||
        getCookie('token') ||
        getCookie('session_token') ||
        null;
    }

    if (!token) {
      return ApiResponse.error(
        res,
        'Access denied. Authentication required. Please provide a valid Bearer token or session.',
        null,
        401
      );
    }

    let decoded = null;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (_) {
      decoded = null;
    }

    if (!decoded || decoded.purpose || decoded.type === 'onboarding_handover') {
      return ApiResponse.error(res, 'Invalid or expired authentication token.', null, 401);
    }

    const portalType = String(decoded.portalType || '');
    const roleLower = String(decoded.roleName || decoded.role_name || decoded.role || '').toLowerCase();
    const isBlockedPortal =
      ['StudentPortal', 'ParentPortal', 'SaaSAdminPortal', 'AttendanceDevice'].includes(portalType) ||
      ['student', 'parent'].includes(roleLower) ||
      Boolean(decoded.studentId || decoded.parentId);

    if (isBlockedPortal) {
      return ApiResponse.error(
        res,
        'Forbidden. Assignment Excel import/export requires Teacher or School Administrator credentials.',
        null,
        403
      );
    }

    req.user = decoded;
    const schoolId = Number(decoded.schoolId || decoded.school_id || 0);
    const actorId = Number(decoded.teacherId || decoded.userId || decoded.id || 0);
    req.user.schoolId = schoolId;
    req.user.school_id = schoolId;
    req.user.id = actorId;
    req.user.userId = actorId;

    if (!schoolId || !actorId) {
      return ApiResponse.error(res, 'School and user context required in authentication token.', null, 401);
    }

    const [schoolRows] = await pool.query(
      'SELECT status FROM school_master WHERE id = ? AND status != 4 LIMIT 1',
      [schoolId]
    );
    if (schoolRows.length === 0) {
      return ApiResponse.error(res, 'School account not found.', null, 404);
    }
    if (Number(schoolRows[0].status) !== 1) {
      return ApiResponse.error(
        res,
        'Your school account is inactive. Access is disabled until reactivated.',
        null,
        403
      );
    }

    const isTeacherToken =
      portalType === 'TeacherPortal' ||
      roleLower === 'teacher' ||
      Boolean(decoded.teacherId);

    if (isTeacherToken) {
      const [teacherRows] = await pool.query(
        'SELECT id, school_id, branch_id, status FROM teacher_master WHERE id = ? AND school_id = ? LIMIT 1',
        [actorId, schoolId]
      );
      if (teacherRows.length === 0 || Number(teacherRows[0].status) !== 1) {
        return ApiResponse.error(
          res,
          'Your teacher account is inactive or not found.',
          null,
          403
        );
      }
      req.user.teacherId = Number(teacherRows[0].id);
      req.user.branchId = teacherRows[0].branch_id || null;
      req.user.branch_id = teacherRows[0].branch_id || null;
      return next();
    }

    const [userRows] = await pool.query(
      'SELECT id, school_id, branch_id, role, admin_type, status FROM user_master WHERE id = ? AND school_id = ? LIMIT 1',
      [actorId, schoolId]
    );
    if (userRows.length === 0 || Number(userRows[0].status) !== 1) {
      return ApiResponse.error(
        res,
        'Your administrator account is inactive or not found.',
        null,
        403
      );
    }

    const dbUser = userRows[0];
    req.user.adminType = Number(dbUser.admin_type);
    req.user.admin_type = Number(dbUser.admin_type);
    req.user.isSuperAdmin = Number(dbUser.admin_type) === 1;
    req.user.roleId = Number(dbUser.role) || null;
    if (!req.user.isSuperAdmin) {
      req.user.branchId = dbUser.branch_id || null;
      req.user.branch_id = dbUser.branch_id || null;
    }

    return next();
  } catch (error) {
    return next(error);
  }
}

authMiddleware.requireCsvPermission = requireCsvPermission;
authMiddleware.teacherOrAdminAuthMiddleware = teacherOrAdminAuthMiddleware;

module.exports = authMiddleware;
