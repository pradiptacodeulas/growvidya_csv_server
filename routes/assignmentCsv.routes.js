const express = require('express');
const AssignmentCsvController = require('../controllers/assignmentCsv.controller');
const authMiddleware = require('../middlewares/auth.middleware');
const { requireCsvPermission, teacherOrAdminAuthMiddleware } = authMiddleware;
const uploadExcelMiddleware = require('../middlewares/upload.middleware');

const adminAssignmentCsvRoutes = express.Router();

// GET /template or /template.xlsx — Download .xlsx Excel template for assignment questions
adminAssignmentCsvRoutes.get(
  ['/template', '/template.xlsx'],
  authMiddleware,
  requireCsvPermission('academic/assignment', ['add', 'edit', 'view']),
  AssignmentCsvController.downloadExcelTemplate
);

// POST /parse-excel or /upload — Parse & validate assignment questions Excel/CSV file
adminAssignmentCsvRoutes.post(
  ['/parse-excel', '/upload'],
  authMiddleware,
  requireCsvPermission('academic/assignment', ['add', 'edit']),
  uploadExcelMiddleware,
  AssignmentCsvController.parseQuestionsExcel
);

const teacherAssignmentCsvRoutes = express.Router();

// GET /template or /template.xlsx — Download .xlsx Excel template for Teacher portal
teacherAssignmentCsvRoutes.get(
  ['/template', '/template.xlsx'],
  teacherOrAdminAuthMiddleware,
  AssignmentCsvController.downloadExcelTemplate
);

// POST /parse-excel or /upload — Parse & validate assignment questions Excel/CSV file for Teacher portal
teacherAssignmentCsvRoutes.post(
  ['/parse-excel', '/upload'],
  teacherOrAdminAuthMiddleware,
  uploadExcelMiddleware,
  AssignmentCsvController.parseQuestionsExcel
);

module.exports = {
  adminAssignmentCsvRoutes,
  teacherAssignmentCsvRoutes,
};
