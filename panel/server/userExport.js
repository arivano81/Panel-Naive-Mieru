'use strict';

const { ZipFile } = require('yazl');
const { measuredUsageMB, userAccessState } = require('./userAccess');

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const spreadsheet = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageRelationships = 'http://schemas.openxmlformats.org/package/2006/relationships';

function xml(value) {
  return String(value ?? '')
    .replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/[&<>"'\r\n\t]/g, char => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
      '\r': '&#13;', '\n': '&#10;', '\t': '&#9;',
    })[char]);
}

function writeWorkbook(sheets) {
  const zip = new ZipFile();
  const part = index => `worksheets/sheet${index + 1}.xml`;
  const relation = (id, type, target, external = '') =>
    `<Relationship Id="${id}" Type="${office}/${type}" Target="${xml(target)}"${external}/>`;
  function add(name, content) {
    zip.addBuffer(Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>${content}`), name);
  }
  function addRelationships(name, entries) {
    add(name, `<Relationships xmlns="${packageRelationships}">${entries.join('')}</Relationships>`);
  }

  add('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    sheets.map((_, index) => `<Override PartName="/xl/${part(index)}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') +
    '</Types>');
  addRelationships('_rels/.rels', [relation('rId1', 'officeDocument', 'xl/workbook.xml')]);
  const sheetTags = sheets.map(({ name }, index) => `<sheet name="${xml(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`);
  add('xl/workbook.xml', `<workbook xmlns="${spreadsheet}" xmlns:r="${office}"><sheets>${sheetTags.join('')}</sheets></workbook>`);
  addRelationships('xl/_rels/workbook.xml.rels', [
    ...sheets.map((_, index) => relation(`rId${index + 1}`, 'worksheet', part(index))),
    relation('rIdStyles', 'styles', 'styles.xml'),
  ]);
  add('xl/styles.xml', `<styleSheet xmlns="${spreadsheet}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`);

  sheets.forEach(({ rows, linkColumn, columns = '', validations = '' }, index) => {
    const links = [];
    const relationships = [];
    const sheetRows = rows.map((values, rowIndex) => {
      const number = rowIndex + 1;
      const cells = values.map((value, column) => {
        const ref = `${String.fromCharCode(65 + column)}${number}`;
        if (rowIndex && column === linkColumn && typeof value === 'string' && /^https?:\/\//i.test(value) && URL.canParse(value)) {
          const id = `rId${number}`;
          links.push(`<hyperlink ref="${ref}" r:id="${id}"/>`);
          relationships.push(relation(id, 'hyperlink', value, ' TargetMode="External"'));
        }
        if (typeof value === 'number' && Number.isFinite(value))
          return `<c r="${ref}"><v>${value}</v></c>`;
        const literal = String(value ?? '').replace(/_x[\da-f]{4}_/gi, match => `_x005F_${match}`);
        return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xml(literal)}</t></is></c>`;
      });
      return `<row r="${number}">${cells.join('')}</row>`;
    });
    const hyperlinks = links.length ? `<hyperlinks>${links.join('')}</hyperlinks>` : '';
    add(`xl/${part(index)}`, `<worksheet xmlns="${spreadsheet}" xmlns:r="${office}">${columns}<sheetData>${sheetRows.join('')}</sheetData>${validations}${hyperlinks}</worksheet>`);
    if (links.length) addRelationships(`xl/worksheets/_rels/sheet${index + 1}.xml.rels`, relationships);
  });
  zip.end();
  return zip.outputStream;
}

function writeUserExport(users, subscriptionLink, now = Date.now()) {
  const header = ['id', 'username', 'email', 'status', 'protocols', 'quota_mb', 'used_mb',
    'created_at', 'expires_at', 'subscription_url'];
  const rows = users.map(user => [
    user.id, user.username, user.email, userAccessState(user, now).reason || 'active',
    Array.isArray(user.protocols) ? user.protocols.join(', ') : '', Number(user.quotaMB) || 0,
    measuredUsageMB(user), user.createdAt, user.expiry, subscriptionLink(user),
  ]);
  return writeWorkbook([{ name: 'Users', rows: [header, ...rows], linkColumn: 9 }]);
}

module.exports = { writeWorkbook, writeUserExport, XLSX_TYPE };
