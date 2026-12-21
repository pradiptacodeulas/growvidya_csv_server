const xlsx = require('xlsx');

class AssignmentCsvModel {
  static normalizeQuestionType(rawType) {
    if (!rawType && rawType !== 0) return null;
    const s = String(rawType)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    if (
      [
        'mcq',
        'multiple_choice',
        'multiple_choice_question',
        'multiple_choice_questions',
        'multiplechoice',
        'single_choice',
        'objective',
      ].includes(s)
    ) {
      return 'MCQ';
    }
    if (['true_false', 'true_or_false', 'tf', 't_f', 'boolean'].includes(s)) {
      return 'TRUE_FALSE';
    }
    if (['short_answer', 'short', 'short_answers', 'short_question', 'sa'].includes(s)) {
      return 'SHORT_ANSWER';
    }
    if (['long_answer', 'long', 'long_answers', 'long_question', 'descriptive', 'essay', 'la'].includes(s)) {
      return 'LONG_ANSWER';
    }
    return null;
  }

  static getQuestionTypeLabel(qType) {
    const norm = AssignmentCsvModel.normalizeQuestionType(qType) || 'MCQ';
    if (norm === 'TRUE_FALSE') return 'True / False';
    if (norm === 'SHORT_ANSWER') return 'Short Answer';
    if (norm === 'LONG_ANSWER') return 'Long Answer';
    return 'Multiple Choice (MCQ)';
  }

  static generateAssignmentQuestionsTemplateBuffer() {
    const headers = [
      'question_type',
      'question',
      'option_a',
      'option_b',
      'option_c',
      'option_d',
      'correct_answer',
      'marks',
      'instructions',
    ];
    const worksheet = xlsx.utils.aoa_to_sheet([headers]);
    worksheet['!cols'] = headers.map((h) => ({
      wch: h === 'question' || h === 'instructions' ? 38 : 20,
    }));
    const workbook = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(workbook, worksheet, 'Assignment_Questions');
    return xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx' });
  }

  static parseAndValidateQuestionsExcel(buffer, existingQuestions = []) {
    if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
      const err = new Error('Please upload a valid Excel (.xlsx, .xls) or CSV file.');
      err.statusCode = 400;
      throw err;
    }

    let workbook;
    try {
      workbook = xlsx.read(buffer, { type: 'buffer', cellDates: false, raw: true });
    } catch (_) {
      const err = new Error('Invalid or corrupted Excel file. Please use the provided Excel template.');
      err.statusCode = 400;
      throw err;
    }

    const firstSheetName = workbook?.SheetNames?.[0];
    if (!firstSheetName) {
      const err = new Error('The uploaded Excel file contains no worksheets.');
      err.statusCode = 400;
      throw err;
    }

    const worksheet = workbook.Sheets[firstSheetName];
    const rawMatrix = xlsx.utils.sheet_to_json(worksheet, {
      header: 1,
      defval: '',
      blankrows: false,
      raw: true,
    });

    if (!Array.isArray(rawMatrix) || rawMatrix.length === 0) {
      const err = new Error('The uploaded Excel file is empty.');
      err.statusCode = 400;
      throw err;
    }

    const normHeader = (h) =>
      String(h || '')
        .replace(/^\uFEFF/, '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');

    const rawHeaders = (rawMatrix[0] || []).map(normHeader);
    const hasQuestionCol = rawHeaders.some((h) =>
      ['question', 'question_statement', 'question_text', 'statement', 'title'].includes(h)
    );
    const hasTypeCol = rawHeaders.some((h) => ['question_type', 'type', 'q_type'].includes(h));
    const hasMarksCol = rawHeaders.some((h) => ['marks', 'mark', 'points', 'score'].includes(h));

    if (!hasQuestionCol || !hasTypeCol || !hasMarksCol) {
      const err = new Error(
        'Invalid Excel template format. Required columns: question_type, question, option_a, option_b, option_c, option_d, correct_answer, marks, instructions.'
      );
      err.statusCode = 400;
      throw err;
    }

    if (rawMatrix.length < 2) {
      const err = new Error('The uploaded Excel file has column headers but contains no question rows.');
      err.statusCode = 400;
      throw err;
    }

    const existingNormalizedMap = new Map();
    if (Array.isArray(existingQuestions)) {
      existingQuestions.forEach((eq, idx) => {
        const text = String(eq?.question || eq?.title || '')
          .trim()
          .toLowerCase()
          .replace(/\s+/g, ' ');
        if (text) {
          existingNormalizedMap.set(text, idx + 1);
        }
      });
    }

    const fileQuestionsNormalizedMap = new Map();
    const parsedRows = [];
    const validQuestions = [];
    const allErrors = [];
    let totalValidMarks = 0;

    const cellToStr = (val) => (val === undefined || val === null ? '' : String(val).trim());

    for (let i = 1; i < rawMatrix.length; i++) {
      const rowCells = rawMatrix[i];
      if (!Array.isArray(rowCells) || rowCells.every((c) => cellToStr(c) === '')) {
        continue;
      }

      const rowNumber = i + 1;
      const rawObj = {};
      rawHeaders.forEach((h, colIdx) => {
        if (h) rawObj[h] = cellToStr(rowCells[colIdx]);
      });

      if (Object.values(rawObj).every((v) => v === '')) {
        continue;
      }

      const rowErrors = [];
      const rawTypeStr = rawObj.question_type ?? rawObj.type ?? rawObj.q_type ?? '';
      const normalizedType = AssignmentCsvModel.normalizeQuestionType(rawTypeStr);

      if (!rawTypeStr) {
        rowErrors.push('Question type is required (MCQ, True / False, Short Answer, or Long Answer).');
      } else if (!normalizedType) {
        rowErrors.push(
          `Invalid question type "${rawTypeStr}". Supported types: MCQ, True / False, Short Answer, Long Answer.`
        );
      }

      const questionText =
        rawObj.question ||
        rawObj.question_statement ||
        rawObj.question_text ||
        rawObj.statement ||
        rawObj.title ||
        '';

      if (!questionText) {
        rowErrors.push('Question statement is required.');
      } else {
        const normQ = questionText.toLowerCase().replace(/\s+/g, ' ');
        if (fileQuestionsNormalizedMap.has(normQ)) {
          rowErrors.push(
            `Duplicate question in Excel file (already appears on row #${fileQuestionsNormalizedMap.get(normQ)}).`
          );
        } else if (existingNormalizedMap.has(normQ)) {
          rowErrors.push(
            `Duplicate question (already exists in the assignment at Question #${existingNormalizedMap.get(normQ)}).`
          );
        } else {
          fileQuestionsNormalizedMap.set(normQ, rowNumber);
        }
      }

      const rawMarksStr = rawObj.marks ?? rawObj.mark ?? rawObj.points ?? rawObj.score ?? '';
      const marksNum = Number(rawMarksStr);
      if (rawMarksStr === '' || isNaN(marksNum) || marksNum <= 0) {
        rowErrors.push('Marks is required and must be a positive number greater than 0.');
      }

      const instructionsText = rawObj.instructions || rawObj.instruction || rawObj.notes || '';
      const optA = rawObj.option_a ?? rawObj.optiona ?? rawObj.a ?? '';
      const optB = rawObj.option_b ?? rawObj.optionb ?? rawObj.b ?? '';
      const optC = rawObj.option_c ?? rawObj.optionc ?? rawObj.c ?? '';
      const optD = rawObj.option_d ?? rawObj.optiond ?? rawObj.d ?? '';
      const rawCorrect = rawObj.correct_answer ?? rawObj.correct ?? rawObj.answer ?? '';

      let options = [];
      let correctAnswerIndex = 0;
      let correctAnswerLabel = '';
      let correctAnswerText = '';

      if (normalizedType === 'MCQ') {
        const missingOpts = [];
        if (!optA) missingOpts.push('Option A');
        if (!optB) missingOpts.push('Option B');
        if (!optC) missingOpts.push('Option C');
        if (!optD) missingOpts.push('Option D');
        if (missingOpts.length > 0) {
          rowErrors.push(`MCQ requires all 4 options (${missingOpts.join(', ')} missing).`);
        }

        options = [{ text: optA }, { text: optB }, { text: optC }, { text: optD }];

        const nonEmptyOptTexts = [optA, optB, optC, optD]
          .filter(Boolean)
          .map((o) => o.toLowerCase().replace(/\s+/g, ' '));
        if (new Set(nonEmptyOptTexts).size !== nonEmptyOptTexts.length) {
          rowErrors.push('MCQ options A, B, C, and D must be distinct.');
        }

        if (!rawCorrect) {
          rowErrors.push('Correct answer is required for MCQ (specify A, B, C, or D).');
        } else {
          const cleanCorr = rawCorrect.trim();
          const upperCorr = cleanCorr.toUpperCase().replace(/^OPTION\s+/i, '').trim();
          const letterMap = { A: 0, B: 1, C: 2, D: 3, '1': 0, '2': 1, '3': 2, '4': 3 };
          if (Object.prototype.hasOwnProperty.call(letterMap, upperCorr)) {
            correctAnswerIndex = letterMap[upperCorr];
            correctAnswerLabel = `Option ${String.fromCharCode(65 + correctAnswerIndex)} (${options[correctAnswerIndex]?.text || ''})`;
            correctAnswerText = options[correctAnswerIndex]?.text || '';
          } else {
            const matchIdx = options.findIndex(
              (o) => o.text && o.text.trim().toLowerCase() === cleanCorr.toLowerCase()
            );
            if (matchIdx !== -1) {
              correctAnswerIndex = matchIdx;
              correctAnswerLabel = `Option ${String.fromCharCode(65 + matchIdx)} (${options[matchIdx].text})`;
              correctAnswerText = options[matchIdx].text;
            } else {
              rowErrors.push(
                `Invalid correct_answer "${rawCorrect}" for MCQ. Must be A, B, C, D or match one of the options.`
              );
            }
          }
        }
      } else if (normalizedType === 'TRUE_FALSE') {
        const tfA = optA || 'True';
        const tfB = optB || 'False';
        options = [{ text: tfA }, { text: tfB }];

        if (!rawCorrect) {
          rowErrors.push('Correct answer is required for True / False question (specify True or False).');
        } else {
          const upperCorr = rawCorrect.trim().toUpperCase().replace(/^OPTION\s+/i, '').trim();
          if (
            ['TRUE', 'T', 'A', '1', 'YES'].includes(upperCorr) ||
            rawCorrect.trim().toLowerCase() === tfA.toLowerCase()
          ) {
            correctAnswerIndex = 0;
            correctAnswerLabel = tfA;
            correctAnswerText = tfA;
          } else if (
            ['FALSE', 'F', 'B', '2', 'NO'].includes(upperCorr) ||
            rawCorrect.trim().toLowerCase() === tfB.toLowerCase()
          ) {
            correctAnswerIndex = 1;
            correctAnswerLabel = tfB;
            correctAnswerText = tfB;
          } else {
            rowErrors.push(
              `Invalid correct_answer "${rawCorrect}" for True / False question. Must be True or False.`
            );
          }
        }
      } else if (normalizedType === 'SHORT_ANSWER' || normalizedType === 'LONG_ANSWER') {
        options = [];
        correctAnswerIndex = 0;
        correctAnswerText = rawCorrect || '';
        correctAnswerLabel = rawCorrect || 'Descriptive / Open Answer';
      }

      const isValid = rowErrors.length === 0;
      const cleanMarks = !isNaN(marksNum) && marksNum > 0 ? Number(marksNum.toFixed(2)) : 0;

      if (isValid) {
        totalValidMarks = Number((totalValidMarks + cleanMarks).toFixed(2));
        validQuestions.push({
          question: questionText,
          question_type: normalizedType,
          marks: cleanMarks,
          instructions: instructionsText,
          correct_answer: correctAnswerIndex,
          correct_answer_text: correctAnswerText,
          options,
        });
      } else {
        rowErrors.forEach((errMsg) => {
          allErrors.push({
            rowNumber,
            question: questionText || '(Empty Question)',
            error: errMsg,
          });
        });
      }

      parsedRows.push({
        rowNumber,
        isValid,
        errors: rowErrors,
        question_type: normalizedType || rawTypeStr || 'Unknown',
        question_type_label: normalizedType
          ? AssignmentCsvModel.getQuestionTypeLabel(normalizedType)
          : rawTypeStr || 'Invalid',
        question: questionText,
        option_a: optA,
        option_b: optB,
        option_c: optC,
        option_d: optD,
        options,
        correct_answer: correctAnswerIndex,
        correct_answer_raw: rawCorrect,
        correct_answer_label: correctAnswerLabel || rawCorrect,
        correct_answer_text: correctAnswerText,
        marks: cleanMarks,
        marks_raw: rawMarksStr,
        instructions: instructionsText,
      });
    }

    if (parsedRows.length === 0) {
      const err = new Error('No question rows found in the uploaded Excel file.');
      err.statusCode = 400;
      throw err;
    }

    return {
      totalRows: parsedRows.length,
      validCount: validQuestions.length,
      errorCount: parsedRows.length - validQuestions.length,
      totalValidMarks,
      rows: parsedRows,
      validQuestions,
      errors: allErrors,
    };
  }
}

module.exports = AssignmentCsvModel;
