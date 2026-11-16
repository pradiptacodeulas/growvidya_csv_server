const jwt = require('jsonwebtoken');
const { pool } = require('../config/db.config');

/**
 * Extracts schoolId from an Express request via verified req.user or verified JWT token.
 */
function extractSchoolIdFromRequest(req) {
  if (!req || typeof req !== 'object') return null;

  const directUserSchoolId = req.user?.schoolId || req.user?.school_id;
  if (directUserSchoolId && !isNaN(Number(directUserSchoolId)) && Number(directUserSchoolId) > 0) {
    return Number(directUserSchoolId);
  }

  let token = null;
  const authHeader = req.headers?.authorization || req.headers?.Authorization;
  if (authHeader && typeof authHeader === 'string') {
    const trimmed = authHeader.trim();
    token = /^bearer\s+/i.test(trimmed) ? trimmed.replace(/^bearer\s+/i, '').trim() : trimmed;
  } else if (req.headers?.['x-access-token'] || req.headers?.token) {
    token = String(req.headers['x-access-token'] || req.headers.token).trim();
  } else if (req.cookies || req.signedCookies) {
    const getCookie = (name) => (name ? req.cookies?.[name] || req.signedCookies?.[name] : null);
    token =
      getCookie(process.env.COOKIE_NAME) ||
      getCookie('growvidya_admin_session') ||
      getCookie('growvidya_session') ||
      getCookie('token') ||
      getCookie('session_token') ||
      null;
  }

  if (token) {
    let decoded = null;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (_) {
      const err = new Error('Invalid or expired authentication token.');
      err.statusCode = 401;
      throw err;
    }
    const tokenSchoolId = decoded?.schoolId || decoded?.school_id;
    if (tokenSchoolId && !isNaN(Number(tokenSchoolId)) && Number(tokenSchoolId) > 0) {
      return Number(tokenSchoolId);
    }
  }

  return null;
}

/**
 * Resolves a target school_id from a numeric value or an authenticated Express request.
 * Throws an error if school_id is missing or invalid.
 */
async function resolveSchoolId(schoolIdOrReq = null, connection = pool) {
  let schoolId = null;

  if (
    typeof schoolIdOrReq === 'number' ||
    (typeof schoolIdOrReq === 'string' && /^\d+$/.test(schoolIdOrReq.trim()))
  ) {
    const parsed = Number(schoolIdOrReq);
    if (parsed > 0) schoolId = parsed;
  } else if (schoolIdOrReq && typeof schoolIdOrReq === 'object') {
    schoolId = extractSchoolIdFromRequest(schoolIdOrReq);
  }

  if (!schoolId) {
    const err = new Error('School context required in authentication token.');
    err.statusCode = 401;
    throw err;
  }

  const [rows] = await connection.query(
    'SELECT id, status FROM school_master WHERE id = ? AND status != 4 LIMIT 1',
    [schoolId]
  );
  if (rows.length === 0) {
    const err = new Error('School account not found.');
    err.statusCode = 404;
    throw err;
  }
  if (Number(rows[0].status) !== 1) {
    const err = new Error('Your school account is inactive. Access is disabled until reactivated.');
    err.statusCode = 403;
    throw err;
  }

  return Number(rows[0].id);
}

/**
 * Checks whether the organization has multiple branches.
 */
async function organizationHasMultipleBranches(schoolIdOrReq = null, connection = pool) {
  const schoolId = await resolveSchoolId(schoolIdOrReq, connection);

  const [schoolRows] = await connection.query(
    'SELECT registration_type FROM school_master WHERE id = ? AND status != 4 LIMIT 1',
    [schoolId]
  );
  if (schoolRows.length === 0) {
    const err = new Error('School account not found.');
    err.statusCode = 404;
    throw err;
  }

  const [branchRows] = await connection.query(
    'SELECT COUNT(id) AS branch_count FROM branch_master WHERE school_id = ? AND status != 4',
    [schoolId]
  );

  const registrationType = String(schoolRows[0].registration_type || '')
    .trim()
    .toLowerCase();
  const branchCount = Number(branchRows[0]?.branch_count || 0);

  return registrationType === 'multiple' || branchCount > 1;
}

module.exports = {
  extractSchoolIdFromRequest,
  resolveSchoolId,
  organizationHasMultipleBranches,
};
