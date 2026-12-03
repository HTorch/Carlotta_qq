import fs from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';

const MAX_XML_BYTES = 4 * 1024 * 1024;

// Read just the main Word body; never extract archives or execute document content.
export async function readRoleDocument(filePath) {
  if (!filePath.toLowerCase().endsWith('.docx')) return fs.readFile(filePath, 'utf8');
  const stat = await fs.stat(filePath);
  if (stat.size > 8 * 1024 * 1024) throw new Error('role DOCX exceeds size limit');
  const zip = await fs.readFile(filePath);
  let end = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65557); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50 && i + 22 + zip.readUInt16LE(i + 20) === zip.length) { end = i; break; }
  }
  if (end < 0 || zip.readUInt16LE(end + 4) || zip.readUInt16LE(end + 6)) throw new Error('invalid role DOCX archive');
  let position = zip.readUInt32LE(end + 16);
  const count = zip.readUInt16LE(end + 10);
  for (let i = 0; i < count; i++) {
    if (position + 46 > end || zip.readUInt32LE(position) !== 0x02014b50) break;
    const nameLength = zip.readUInt16LE(position + 28);
    const next = position + 46 + nameLength + zip.readUInt16LE(position + 30) + zip.readUInt16LE(position + 32);
    if (next > end) throw new Error('invalid role DOCX directory');
    const name = zip.subarray(position + 46, position + 46 + nameLength).toString('utf8');
    if (name === 'word/document.xml') {
      const flags = zip.readUInt16LE(position + 8);
      const method = zip.readUInt16LE(position + 10);
      const size = zip.readUInt32LE(position + 20);
      const outputSize = zip.readUInt32LE(position + 24);
      const local = zip.readUInt32LE(position + 42);
      if (flags & 1 || outputSize > MAX_XML_BYTES || local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) throw new Error('unsupported role DOCX entry');
      const offset = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      if (offset + size > zip.length) throw new Error('truncated role DOCX entry');
      const compressed = zip.subarray(offset, offset + size);
      const data = method === 8 ? inflateRawSync(compressed, { maxOutputLength: MAX_XML_BYTES }) : method === 0 ? compressed : null;
      if (!data || data.length !== outputSize || data.length > MAX_XML_BYTES) throw new Error('invalid role DOCX body');
      const xml = data.toString('utf8');
      if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('unsupported role DOCX XML');
      const body = xml.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/u)?.[1];
      if (!body) throw new Error('missing role DOCX body');
      const decode = value => value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, key) => {
        if (key[0] === '#') {
          const code = key[1].toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
          return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
        }
        return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[key.toLowerCase()] ?? entity;
      });
      const visible = body.replace(/<w:del\b[^>]*>[\s\S]*?<\/w:del>/gu, '');
      return [...visible.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:(tab|br|cr)\b[^>]*\/>|<\/w:p>/gu)]
        .map(([, text, separator]) => text !== undefined ? decode(text) : separator === 'tab' ? '\t' : '\n').join('').trim();
    }
    position = next;
  }
  throw new Error('role DOCX has no document.xml');
}
