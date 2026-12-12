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

function writeUserExport(users, subscriptionLink, now = Date.now()) {
  const zip = new ZipFile();
  const rows = [];
  const links = [];
  const relationships = [];
  const header = ['id', 'username', 'email', 'status', 'protocols', 'quota_mb', 'used_mb',
    'created_at', 'expires_at', 'subscription_url'];

  function row(values, number) {
    const cells = values.map((value, index) => {
      const ref = `${String.fromCharCode(65 + index)}${number}`;
      if (typeof value === 'number' && Number.isFinite(value))
        return `<c r="${ref}"><v>${value}</v></c>`;
      const literal = String(value ?? '').replace(/_x[\da-f]{4}_/gi, match => `_x005F_${match}`);
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xml(literal)}</t></is></c>`;
    });
    rows.push(`<row r="${number}">${cells.join('')}</row>`);
  }

  row(header, 1);
  for (const [index, user] of users.entries()) {
    const number = index + 2;
    const link = subscriptionLink(user);
    row([user.id, user.username, user.email, userAccessState(user, now).reason || 'active',
      Array.isArray(user.protocols) ? user.protocols.join(', ') : '', Number(user.quotaMB) || 0,
      measuredUsageMB(user), user.createdAt, user.expiry, link], number);
    const url = URL.canParse(link || '') ? new URL(link) : null;
    if (url && ['http:', 'https:'].includes(url.protocol)) {
      const id = `rId${number}`;
      links.push(`<hyperlink ref="J${number}" r:id="${id}"/>`);
      relationships.push(`<Relationship Id="${id}" Type="${office}/hyperlink" Target="${xml(link)}" TargetMode="External"/>`);
    }
  }

  function add(name, content) {
    zip.addBuffer(Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>${content}`), name);
  }
  add('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>');
  add('_rels/.rels', `<Relationships xmlns="${packageRelationships}"><Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  add('xl/workbook.xml', `<workbook xmlns="${spreadsheet}" xmlns:r="${office}"><sheets><sheet name="Users" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  add('xl/_rels/workbook.xml.rels', `<Relationships xmlns="${packageRelationships}"><Relationship Id="rId1" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`);
  const hyperlinks = links.length ? `<hyperlinks>${links.join('')}</hyperlinks>` : '';
  add('xl/worksheets/sheet1.xml', `<worksheet xmlns="${spreadsheet}" xmlns:r="${office}"><sheetData>${rows.join('')}</sheetData>${hyperlinks}</worksheet>`);
  if (links.length)
    add('xl/worksheets/_rels/sheet1.xml.rels', `<Relationships xmlns="${packageRelationships}">${relationships.join('')}</Relationships>`);
  zip.end();
  return zip.outputStream;
}

module.exports = { writeUserExport, XLSX_TYPE };
