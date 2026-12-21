const AssignmentCsvModel = require('../models/assignmentCsv.model');
const ApiResponse = require('../utils/api.response');

class AssignmentCsvController {
  /**
   * GET /api/v1/{admin|teacher}/academics/assignments/questions/template(.xlsx)
   * Downloads the .xlsx Excel template for bulk assignment questions upload.
   */
  static async downloadExcelTemplate(req, res, next) {
    try {
      const buffer = Buffer.from(AssignmentCsvModel.generateAssignmentQuestionsTemplateBuffer());
      const fileName = 'assignment_questions_template.xlsx';

      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename=${fileName}; filename*=UTF-8''${fileName}`
      );
      res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
      res.setHeader('Content-Length', String(buffer.length));
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');

      return res.status(200).end(buffer);
    } catch (error) {
      return next(error);
    }
  }

  /**
   * POST /api/v1/{admin|teacher}/academics/assignments/questions/parse-excel
   * Parses and validates uploaded assignment questions (.xlsx, .xls, .csv)
   * against schema rules and any existing questions already in the form.
   */
  static async parseQuestionsExcel(req, res, next) {
    try {
      if (!req.file || !req.file.buffer) {
        return ApiResponse.error(
          res,
          'Please upload a valid Excel (.xlsx, .xls) or CSV file.',
          null,
          400
        );
      }

      let existingQuestions = [];
      const rawExisting = req.body?.existingQuestions ?? req.body?.existing_questions;
      if (rawExisting) {
        try {
          existingQuestions =
            typeof rawExisting === 'string' ? JSON.parse(rawExisting) : rawExisting;
        } catch (_) {
          existingQuestions = [];
        }
      }

      const result = AssignmentCsvModel.parseAndValidateQuestionsExcel(
        req.file.buffer,
        existingQuestions
      );

      return ApiResponse.success(
        res,
        result.errorCount === 0
          ? `Validated ${result.validCount} question(s) successfully.`
          : `Processed ${result.totalRows} row(s): ${result.validCount} valid, ${result.errorCount} with validation errors.`,
        result
      );
    } catch (error) {
      return next(error);
    }
  }
}

module.exports = AssignmentCsvController;
