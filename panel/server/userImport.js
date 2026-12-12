'use strict';

const { posix } = require('node:path');
const yauzl = require('yauzl');
const { SaxesParser } = require('saxes');
const { writeWorkbook } = require('./userExport');

const UPLOAD_LIMIT = 2 * 1024 * 1024;
const PART_LIMIT = 4 * 1024 * 1024;
const MAX_ROWS = 500;
const fields = ['username', 'email', 'password', 'naive', 'mieru', 'hysteria2', 'vless',
  'quota_gb', 'expires_on', 'mieru_allow_loopback_ip', 'mieru_allow_private_ip'];
const protocolFields = { naive: 'naive', mieru: 'mieru', hysteria2: 'hy2', vless: 'vless' };

class ImportError extends Error {}

function writeImportTemplate() {
  const validations = '<dataValidations count="2">' +
    '<dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="D2:G501 J2:K501"><formula1>"TRUE,FALSE"</formula1></dataValidation>' +
    '<dataValidation type="decimal" operator="greaterThanOrEqual" allowBlank="1" showErrorMessage="1" sqref="H2:H501"><formula1>0</formula1></dataValidation>' +
    '</dataValidations>';
  return writeWorkbook([
    { name: 'Пользователи', rows: [fields],
      columns: '<cols><col min="1" max="3" width="27" customWidth="1" style="1"/><col min="4" max="8" width="13" customWidth="1"/><col min="9" max="9" width="16" customWidth="1" style="1"/><col min="10" max="11" width="27" customWidth="1"/></cols>',
      validations },
    { name: 'Инструкция', columns: '<cols><col min="1" max="1" width="120" customWidth="1"/></cols>',
      rows: [
        ['Заполните лист «Пользователи» и сохраните файл как XLSX. До 500 учётных записей.'],
        ['Логин обязателен. Email и пароль можно оставить пустыми. Панель сгенерирует новый пароль.'],
        ['Пароль и логин задавайте текстом, чтобы Excel сохранял ведущие нули. Формулы запрещены.'],
        ['Для переключателей укажите TRUE или FALSE. Если все протоколы пусты, включатся Naive и Mieru.'],
        ['Квота в ГБ. Пустое поле и 0 означают отсутствие лимита. Дата окончания в формате ГГГГ-ММ-ДД (UTC).'],
        ['Пример (перенесите нужные поля на лист «Пользователи»):'],
        fields,
        ['example.user', 'user@example.org', '', 'TRUE', 'TRUE', 'FALSE', 'FALSE', 25, '2027-12-31', 'FALSE', 'FALSE'],
      ] },
  ]);
}

function writeImportReport(rows, protocols) {
  const sheets = [{ name: 'Результаты', linkColumn: 5, rows: [
    ['row', 'username', 'email', 'result', 'details', 'subscription_url'],
    ...rows.map(row => [row.row, row.username, row.email, row.status,
      row.issues.map(issue => issue.field + ': ' + issue.message).join('\n'), row.link]),
  ] }];
  const summary = [['item', 'result'], ['total', rows.length],
    ...['created', 'skipped', 'failed'].map(status => [status, rows.filter(row => row.status === status).length]),
    ...Object.entries(protocols || {})];
  return writeWorkbook([...sheets, { name: 'Итог', rows: summary }]);
}

async function unpack(input) {
  if (!Buffer.isBuffer(input) || !input.length || input.length > UPLOAD_LIMIT)
    throw new ImportError('Upload an XLSX file of up to 2 MB');
  const zip = await yauzl.fromBufferPromise(input, { validateEntrySizes: true, strictFileNames: true });
  const parts = new Map();
  const names = new Set();
  let total = 0;
  try {
    if (zip.entryCount > 128) throw new ImportError('Workbook contains too many parts');
    for await (const entry of zip.eachEntry()) {
      const { fileName, uncompressedSize, generalPurposeBitFlag } = entry;
      total += uncompressedSize;
      if (uncompressedSize > PART_LIMIT || total > 12 * 1024 * 1024)
        throw new ImportError('Expanded workbook is too large');
      if (names.has(fileName) || generalPurposeBitFlag & 1 || /vbaProject|macrosheets/i.test(fileName))
        throw new ImportError('Workbook contains unsupported or duplicate parts');
      names.add(fileName);
      if (!/^(?:\[Content_Types\]\.xml|xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml))$/.test(fileName)) continue;
      const stream = await zip.openReadStreamPromise(entry);
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      parts.set(fileName, new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    }
  } finally {
    zip.close();
  }
  if (/macroEnabled|vbaProject/i.test(parts.get('[Content_Types].xml') || ''))
    throw new ImportError('Macro-enabled workbooks are not supported');
  return parts;
}

function readXml(source, { open, close, content }) {
  if (source === undefined) throw new ImportError('A required XLSX part is missing');
  const parser = new SaxesParser();
  parser.on('doctype', () => { throw new ImportError('XML declarations with DTD are not supported'); });
  if (open) parser.on('opentag', tag => open(tag.name.split(':').at(-1), tag.attributes));
  if (close) parser.on('closetag', tag => close(tag.name.split(':').at(-1)));
  if (content) {
    parser.on('text', content);
    parser.on('cdata', content);
  }
  parser.write(source).close();
}

function excelText(text) {
  return text.replace(/_x([0-9a-f]{4})_/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
}

function sharedStrings(source) {
  if (source === undefined) return [];
  const values = [];
  let value = '';
  let capture = false;
  let phonetic = false;
  readXml(source, {
    open(name) {
      if (name === 'si') value = '';
      if (name === 'rPh') phonetic = true;
      if (name === 't' && !phonetic) capture = true;
    },
    close(name) {
      if (name === 't') capture = false;
      if (name === 'rPh') phonetic = false;
      if (name === 'si') values.push(excelText(value));
    },
    content(text) { if (capture) value += text; },
  });
  return values;
}

function readRows(source, strings) {
  const rows = [];
  let row;
  let cell;
  let capture = false;
  let previousRow = 0;
  readXml(source, {
    open(name, attrs) {
      if (name === 'row') {
        const number = Number(attrs.r ?? previousRow + 1);
        if (!Number.isInteger(number) || number <= previousRow || number > 1048576)
          throw new ImportError('Invalid worksheet row number');
        previousRow = number;
        row = { row: number, cells: new Map() };
      }
      if (name === 'c' && row) {
        const ref = /^([A-Z]{1,3})([1-9]\d*)$/.exec(attrs.r || '');
        if (!ref || Number(ref[2]) !== row.row || row.cells.has(ref[1]))
          throw new ImportError('Invalid or duplicate worksheet cell');
        cell = { column: ref[1], type: attrs.t || 'n', text: '' };
        row.cells.set(ref[1], '');
      }
      if (cell && name === 'f') throw new ImportError('Formulas are not allowed on the users sheet');
      if (cell && (name === 't' || name === 'v')) capture = true;
    },
    close(name) {
      if (name === 't' || name === 'v') capture = false;
      if (name === 'c' && cell) {
        const { type, text, column } = cell;
        let value = text;
        if (type === 's') {
          if (!/^\d+$/.test(text) || strings[Number(text)] === undefined)
            throw new ImportError('Invalid shared string reference');
          value = strings[Number(text)];
        } else if (type === 'inlineStr' || type === 'str') {
          value = excelText(text);
        } else if (type === 'e') {
          throw new ImportError('Excel error in cell ' + column + row.row);
        } else if (!['n', 'b', 'd'].includes(type)) {
          throw new ImportError('Unsupported Excel cell type');
        }
        if (value.length > 1024) throw new ImportError('Excel cell is too long: ' + column + row.row);
        row.cells.set(column, { value, type });
        cell = null;
      }
      if (name === 'row' && row) {
        if ([...row.cells.values()].some(entry => entry.value !== '')) rows.push(row);
        if (rows.length > MAX_ROWS + 1) throw new ImportError('Limit of 500 users exceeded');
        row = null;
      }
    },
    content(text) { if (capture && cell) cell.text += text; },
  });
  return rows;
}

async function readImport(input) {
  try {
    const parts = await unpack(input);
    let id;
    let date1904 = false;
    readXml(parts.get('xl/workbook.xml'), { open(name, attrs) {
      if (name === 'workbookPr') date1904 = ['1', 'true'].includes(attrs.date1904);
      if (name !== 'sheet' || !['Пользователи', 'Users'].includes(attrs.name)) return;
      if (id) throw new ImportError('Only one users sheet is allowed');
      id = attrs['r:id'];
    } });
    if (!id) throw new ImportError('The users sheet is missing; use the import template');
    let target;
    readXml(parts.get('xl/_rels/workbook.xml.rels'), { open(name, attrs) {
      if (name !== 'Relationship' || attrs.Id !== id) return;
      if (target || attrs.TargetMode === 'External' || !attrs.Type?.endsWith('/worksheet') || !attrs.Target)
        throw new ImportError('Invalid users worksheet reference');
      target = attrs.Target.startsWith('/') ? attrs.Target.slice(1) : posix.join('xl', attrs.Target);
    } });
    if (!target || !/^xl\/worksheets\/[^/]+\.xml$/.test(target))
      throw new ImportError('Invalid users worksheet location');
    const [header, ...rows] = readRows(parts.get(target), sharedStrings(parts.get('xl/sharedStrings.xml')));
    const columns = new Map();
    for (const [column, entry] of header?.cells || []) {
      const field = entry.value.trim();
      if (!field) continue;
      if (!fields.includes(field) || [...columns.values()].includes(field))
        throw new ImportError('Unknown or duplicate header; use the import template');
      columns.set(column, field);
    }
    if (header?.row !== 1 || ![...columns.values()].includes('username'))
      throw new ImportError('Row 1 must contain the username header');
    return rows.map(({ row, cells }) => {
      const values = {};
      for (const [column, entry] of cells) {
        if (entry.value === '') continue;
        if (!columns.has(column)) throw new ImportError('Missing header for column ' + column);
        values[columns.get(column)] = entry;
      }
      return { row, values, date1904 };
    });
  } catch (error) {
    if (error instanceof ImportError) throw error;
    throw new ImportError('Invalid XLSX workbook');
  }
}

function inspectImport(rows, { validate, usernameExists, emailExists, hy2Enabled }) {
  const names = new Map();
  const emails = new Map();
  for (const { values } of rows) {
    const username = values.username?.value.trim();
    const email = values.email?.value.trim().toLowerCase();
    if (username) names.set(username, (names.get(username) || 0) + 1);
    if (email) emails.set(email, (emails.get(email) || 0) + 1);
  }
  return rows.map(({ row, values, date1904 }) => {
    const get = field => values[field]?.value.trim() || '';
    const issues = [];
    const issue = (field, message) => issues.push({ field, message });
    const username = get('username');
    const email = get('email') || null;
    const password = values.password?.value;
    const textTypes = ['s', 'inlineStr', 'str'];
    if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(username) || !textTypes.includes(values.username?.type))
      issue('username', 'Use text with 1–64 letters, digits, periods, underscores or hyphens');
    if (password !== undefined && (!textTypes.includes(values.password.type) ||
        password.length < 8 || Buffer.byteLength(password) > 72 || /[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(password)))
      issue('password', 'Use text with at least 8 characters and at most 72 UTF-8 bytes, without control characters');
    if (email && (email.length > 254 || /[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(email)))
      issue('email', 'Use at most 254 characters without control characters');
    function flag(field) {
      const value = get(field).toLowerCase();
      if (['true', '1', 'да', 'yes'].includes(value)) return true;
      if (['false', '0', 'нет', 'no', ''].includes(value)) return false;
      issue(field, 'Use TRUE or FALSE');
      return false;
    }
    const protocols = Object.keys(protocolFields).some(get)
      ? Object.entries(protocolFields).filter(([field]) => flag(field)).map(([, protocol]) => protocol)
      : undefined;
    if (protocols?.includes('hy2') && !hy2Enabled) issue('hysteria2', 'Enable Hysteria2 before assigning it to users');
    const quota = get('quota_gb');
    const quotaGb = quota && /^(?:\d+(?:[.,]\d+)?|[.,]\d+)$/.test(quota) ? Number(quota.replace(',', '.')) : 0;
    if (quota && (!/^(?:\d+(?:[.,]\d+)?|[.,]\d+)$/.test(quota) || !Number.isSafeInteger(Math.round(quotaGb * 1024))))
      issue('quota_gb', 'Use a non-negative number within the supported range');
    let date = get('expires_on');
    if (date && values.expires_on.type === 'n' && /^\d+$/.test(date)) {
      const serial = Number(date);
      if (serial > 0 && serial < 2957004 && (date1904 || serial !== 60)) {
        const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, serial < 60 ? 31 : 30);
        date = new Date(epoch + serial * 86400000).toISOString().slice(0, 10);
      }
    }
    if (date && values.expires_on.type === 'd' && /T00:00:00(?:\.0+)?Z?$/.test(date)) date = date.slice(0, 10);
    const parsedDate = new Date(date + 'T00:00:00.000Z');
    if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(+parsedDate) ||
        parsedDate.toISOString().slice(0, 10) !== date))
      issue('expires_on', 'Use a real calendar date in YYYY-MM-DD format');
    const mieruAllowLoopbackIP = flag('mieru_allow_loopback_ip');
    const mieruAllowPrivateIP = flag('mieru_allow_private_ip');
    if (names.get(username) > 1) issue('username', 'Duplicate login in the workbook');
    if (email && emails.get(email.toLowerCase()) > 1) issue('email', 'Duplicate email in the workbook');
    const validation = validate({ username, email, protocols, quotaGb }, false);
    if (validation.error && !issues.some(entry => ['username', 'email'].includes(entry.field))) {
      const field = validation.error.startsWith('email') ? 'email' :
        validation.error.startsWith('VLESS') ? 'vless' : 'protocols';
      issue(field, validation.error);
    }
    let status = issues.length ? 'invalid' : 'ready';
    if (status === 'ready') {
      if (usernameExists(username)) issue('username', 'Login already exists');
      if (email && emailExists(email)) issue('email', 'Email already exists');
      if (issues.length) status = 'skipped';
    }
    return { row, username, email, status, issues, validation, password,
      expiry: date ? date + 'T00:00:00.000Z' : null, mieruAllowLoopbackIP, mieruAllowPrivateIP };
  });
}

function publicRow({ row, username, email, status, issues }) {
  return { row, username, email, status, issues };
}

async function commitImportRows(rows, { prepare, transaction, conflict, insert, link, apply, progress }) {
  const ready = rows.filter(row => row.status === 'ready');
  const prepared = [];
  for (const row of ready) {
    prepared.push([row, await prepare(row)]);
    progress(prepared.length);
  }
  const completed = await transaction(() => prepared.map(([row, user]) => {
    const issue = conflict(row);
    if (issue) return { ...publicRow(row), status: 'skipped', issues: [issue] };
    const result = insert(user);
    if (!result.created) return { ...publicRow(row), status: 'skipped',
      issues: [{ field: 'username', message: 'Login already exists' }] };
    return { ...publicRow(row), status: 'created', link: link(result.user) };
  }));
  const byRow = new Map(completed.map(row => [row.row, row]));
  const results = rows.map(row => byRow.get(row.row) || publicRow(row));
  let protocols = null;
  let applied = null;
  if (results.some(row => row.status === 'created')) {
    try {
      protocols = await apply();
      applied = Object.values(protocols).every(status => status !== 'failed');
    } catch { applied = false; }
    if (!applied) for (const row of completed) {
      if (row.status === 'created') row.issues = [{ field: 'vpn', message: 'VPN settings failed to apply' }];
    }
  }
  return { rows: results, applied, protocols };
}

module.exports = {
  UPLOAD_LIMIT, ImportError, readImport, inspectImport, commitImportRows, publicRow, writeImportTemplate, writeImportReport,
};
