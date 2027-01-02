import { X509Certificate, createHash, timingSafeEqual, verify as cryptoVerify } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { inflateRawSync } from "node:zlib";

const XMLDSIG_NS = "http://www.w3.org/2000/09/xmldsig#";

const DEFAULT_MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024; // 256 MiB
const DEFAULT_MAX_ZIP_ENTRIES = 20_000;

const ALLOWED_DIGEST_ALGORITHMS: Readonly<
  Record<string, { nodeHash: "sha256" | "sha384" | "sha512"; byteLength: number }>
> = {
  "http://www.w3.org/2001/04/xmlenc#sha256": { nodeHash: "sha256", byteLength: 32 },
  "http://www.w3.org/2001/04/xmldsig-more#sha384": { nodeHash: "sha384", byteLength: 48 },
  "http://www.w3.org/2001/04/xmlenc#sha512": { nodeHash: "sha512", byteLength: 64 },
};

const ALLOWED_SIGNATURE_ALGORITHMS: Readonly<
  Record<string, { nodeHash: "sha256" | "sha384" | "sha512"; kind: "rsa" | "ecdsa" }>
> = {
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256": { nodeHash: "sha256", kind: "rsa" },
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha384": { nodeHash: "sha384", kind: "rsa" },
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha512": { nodeHash: "sha512", kind: "rsa" },
  "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256": { nodeHash: "sha256", kind: "ecdsa" },
  "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha384": { nodeHash: "sha384", kind: "ecdsa" },
  "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha512": { nodeHash: "sha512", kind: "ecdsa" },
};

interface C14nMode {
  exclusive: boolean;
  withComments: boolean;
}

const ALLOWED_C14N_ALGORITHMS: Readonly<Record<string, C14nMode>> = {
  "http://www.w3.org/2001/10/xml-exc-c14n#": { exclusive: true, withComments: false },
  "http://www.w3.org/2001/10/xml-exc-c14n#WithComments": { exclusive: true, withComments: true },
  "http://www.w3.org/TR/2001/REC-xml-c14n-20010315": { exclusive: false, withComments: false },
  "http://www.w3.org/TR/2001/REC-xml-c14n-20010315#WithComments": {
    exclusive: false,
    withComments: true,
  },
  "http://www.w3.org/2006/12/xml-c14n11": { exclusive: false, withComments: false },
  "http://www.w3.org/2006/12/xml-c14n11#WithComments": { exclusive: false, withComments: true },
};

const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export interface CepSignatureVerificationOptions {
  requireXmlDsigCrypto?: boolean;
  maxUncompressedBytes?: number;
  maxEntries?: number;
}

export interface CepSignatureVerificationResult {
  valid: boolean;
  targetPath: string;
  bundleVersion: string | null;
  verifiedFileCount: number;
  missingFiles: string[];
  mismatchedFiles: string[];
  unlistedFiles: string[];
  xmlDsigValid: boolean;
  certificateSubject: string | null;
  errors: string[];
}

interface BundleReader {
  listFiles(): Promise<string[]>;
  readFile(relPath: string): Promise<Buffer | null>;
}

// ---------------------------------------------------------------------------
// IEEE 802.3 CRC-32 (zero external dependencies, Node >= 20 compatible)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Safe path & ZIP entry validation
// ---------------------------------------------------------------------------

function validateBundleRelativePath(rawPath: string, label: string): string {
  if (rawPath.length === 0) {
    throw new Error(`Invalid ${label}: path must not be empty`);
  }
  if (rawPath.includes("\0")) {
    throw new Error(`Unsafe ${label}: path contains NUL byte`);
  }
  if (rawPath.includes("\\")) {
    throw new Error(`Unsafe ${label}: backslash separator is not permitted ('${rawPath}')`);
  }
  if (rawPath.startsWith("/") || /^[A-Za-z]:/.test(rawPath)) {
    throw new Error(`Unsafe ${label}: absolute path is not permitted ('${rawPath}')`);
  }

  const segments = rawPath.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      throw new Error(`Unsafe ${label}: path traversal or empty segment ('${rawPath}')`);
    }
  }
  return segments.join("/");
}

function isPathInsideRoot(candidateRealPath: string, rootRealPath: string): boolean {
  const rel = path.relative(rootRealPath, candidateRealPath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

// ---------------------------------------------------------------------------
// Directory Bundle Reader
// ---------------------------------------------------------------------------

async function openDirectoryBundleReader(dirPath: string): Promise<BundleReader> {
  const realRoot = await fs.realpath(dirPath);
  const fileMap = new Map<string, string>();
  const activeDirs = new Set<string>();
  const toDirKey = (p: string): string =>
    process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p;

  async function walk(currentDir: string, prefix: string): Promise<void> {
    const dirKey = toDirKey(currentDir);
    if (activeDirs.has(dirKey)) {
      throw new Error(`Unsafe symlink cycle detected at '${prefix || "."}'`);
    }
    activeDirs.add(dirKey);

    try {
      const entries = await fs.readdir(currentDir, { withFileTypes: true });
      entries.sort((a, b) => compareCodeUnits(a.name, b.name));

      for (const entry of entries) {
        if (entry.name.includes("\0") || entry.name.includes("/") || entry.name.includes("\\")) {
          throw new Error(`Unsafe directory entry name '${entry.name}'`);
        }
        const absPath = path.join(currentDir, entry.name);
        const relPath = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;

        if (entry.isSymbolicLink()) {
          const realTarget = await fs.realpath(absPath);
          if (!isPathInsideRoot(realTarget, realRoot)) {
            throw new Error(`Unsafe symlink '${relPath}' escapes CEP bundle root`);
          }
          const targetStat = await fs.stat(realTarget);
          if (targetStat.isDirectory()) {
            await walk(realTarget, relPath);
          } else if (targetStat.isFile()) {
            fileMap.set(validateBundleRelativePath(relPath, "bundle file"), realTarget);
          }
        } else if (entry.isDirectory()) {
          await walk(absPath, relPath);
        } else if (entry.isFile()) {
          fileMap.set(validateBundleRelativePath(relPath, "bundle file"), absPath);
        }
      }
    } finally {
      activeDirs.delete(dirKey);
    }
  }

  await walk(realRoot, "");
  const sortedPaths = [...fileMap.keys()].sort(compareCodeUnits);

  return {
    async listFiles(): Promise<string[]> {
      return [...sortedPaths];
    },
    async readFile(relPath: string): Promise<Buffer | null> {
      const abs = fileMap.get(relPath);
      if (abs === undefined) {
        return null;
      }
      return fs.readFile(abs);
    },
  };
}

// ---------------------------------------------------------------------------
// Pure-Node ZIP / .zxp Central Directory + Store/Deflate Reader
// ---------------------------------------------------------------------------

interface ZipCentralEntry {
  rawName: string;
  name: string;
  compressionMethod: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function parseZipArchive(
  buf: Buffer,
  maxUncompressedBytes: number,
  maxEntries: number,
): Map<string, Buffer> {
  if (buf.length < 22) {
    throw new Error("Invalid ZIP/ZXP archive: file is smaller than minimum ZIP header");
  }

  const minEocdOffset = Math.max(0, buf.length - 22 - 65_535);
  let eocdOffset = -1;
  for (let pos = buf.length - 22; pos >= minEocdOffset; pos -= 1) {
    if (buf.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) {
        eocdOffset = pos;
        break;
      }
    }
  }

  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP/ZXP archive: End of Central Directory (EOCD) signature not found");
  }

  const diskNumber = buf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (
    diskNumber === 0xffff ||
    cdStartDisk === 0xffff ||
    entriesOnDisk === 0xffff ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error("Unsupported ZIP64 archive");
  }
  if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error("Unsupported multi-disk ZIP archive");
  }
  if (totalEntries > maxEntries) {
    throw new Error(`ZIP archive entry count (${totalEntries}) exceeds limit (${maxEntries})`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error("Invalid ZIP/ZXP archive: Central Directory extends past EOCD");
  }

  const centralEntries: ZipCentralEntry[] = [];
  const seenNames = new Set<string>();
  let declaredUncompressedTotal = 0;
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new Error("Invalid ZIP/ZXP archive: truncated Central Directory entry");
    }
    if (buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("Invalid ZIP/ZXP archive: bad Central Directory header signature");
    }

    const flags = buf.readUInt16LE(cursor + 8);
    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const fileNameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const nextCursor = cursor + 46 + fileNameLen + extraLen + commentLen;
    if (nextCursor > cdOffset + cdSize) {
      throw new Error("Invalid ZIP/ZXP archive: Central Directory entry exceeds directory bounds");
    }

    if ((flags & 0x01) !== 0) {
      throw new Error("Unsupported encrypted ZIP entry");
    }

    const rawName = buf.subarray(cursor + 46, cursor + 46 + fileNameLen).toString("utf8");
    cursor = nextCursor;

    const isDirEntry = rawName.endsWith("/");
    if (isDirEntry) {
      const stripped = rawName.slice(0, -1);
      if (stripped.length > 0) {
        validateBundleRelativePath(stripped, "ZIP directory entry");
      }
      continue;
    }

    const safeName = validateBundleRelativePath(rawName, "ZIP entry");
    if (seenNames.has(safeName)) {
      throw new Error(`Unsafe ZIP/ZXP archive: duplicate entry '${safeName}'`);
    }
    seenNames.add(safeName);

    declaredUncompressedTotal += uncompressedSize;
    if (
      uncompressedSize > maxUncompressedBytes ||
      declaredUncompressedTotal > maxUncompressedBytes
    ) {
      throw new Error(
        `ZIP/ZXP uncompressed size limit exceeded (max ${maxUncompressedBytes} bytes)`,
      );
    }

    centralEntries.push({
      rawName,
      name: safeName,
      compressionMethod,
      crc32: expectedCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  const files = new Map<string, Buffer>();
  let actualUncompressedTotal = 0;

  for (const entry of centralEntries) {
    if (entry.localHeaderOffset + 30 > cdOffset) {
      throw new Error(`Invalid ZIP/ZXP archive: local header out of bounds for '${entry.name}'`);
    }
    if (buf.readUInt32LE(entry.localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP/ZXP archive: bad local header signature for '${entry.name}'`);
    }

    const lfNameLen = buf.readUInt16LE(entry.localHeaderOffset + 26);
    const lfExtraLen = buf.readUInt16LE(entry.localHeaderOffset + 28);
    const lfNameStart = entry.localHeaderOffset + 30;
    const lfNameEnd = lfNameStart + lfNameLen;
    if (lfNameEnd > cdOffset) {
      throw new Error(
        `Invalid ZIP/ZXP archive: local header filename out of bounds for '${entry.name}'`,
      );
    }
    const lfRawName = buf.subarray(lfNameStart, lfNameEnd).toString("utf8");
    if (lfRawName !== entry.rawName) {
      throw new Error(
        `Unsafe ZIP/ZXP archive: local header filename ('${lfRawName}') mismatches central directory ('${entry.rawName}')`,
      );
    }

    const dataStart = lfNameEnd + lfExtraLen;
    const dataEnd = dataStart + entry.compressedSize;

    if (dataEnd > cdOffset || dataEnd > buf.length) {
      throw new Error(`Invalid ZIP/ZXP archive: compressed data out of bounds for '${entry.name}'`);
    }

    const rawSlice = buf.subarray(dataStart, dataEnd);
    const remainingBudget = maxUncompressedBytes - actualUncompressedTotal;
    if (remainingBudget < 0) {
      throw new Error(
        `ZIP/ZXP uncompressed size limit exceeded (max ${maxUncompressedBytes} bytes)`,
      );
    }
    const entryBudget = Math.min(entry.uncompressedSize, remainingBudget);

    let content: Buffer;
    if (entry.compressionMethod === 0) {
      if (rawSlice.length > entryBudget) {
        throw new Error(
          `ZIP/ZXP uncompressed size limit exceeded (max ${maxUncompressedBytes} bytes)`,
        );
      }
      content = Buffer.from(rawSlice);
    } else if (entry.compressionMethod === 8) {
      try {
        content = inflateRawSync(rawSlice, { maxOutputLength: Math.max(1, entryBudget) });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ERR_BUFFER_TOO_LARGE") {
          throw new Error(
            `ZIP/ZXP uncompressed size limit exceeded while inflating '${entry.name}' (max ${maxUncompressedBytes} bytes)`,
          );
        }
        throw new Error(
          `Invalid ZIP/ZXP deflate stream for '${entry.name}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      throw new Error(
        `Unsupported ZIP compression method ${entry.compressionMethod} for '${entry.name}'`,
      );
    }

    if (content.length !== entry.uncompressedSize) {
      throw new Error(
        `ZIP/ZXP uncompressed size mismatch for '${entry.name}' (header=${entry.uncompressedSize}, actual=${content.length})`,
      );
    }
    if (computeCrc32(content) !== entry.crc32) {
      throw new Error(`ZIP/ZXP CRC-32 checksum mismatch for '${entry.name}'`);
    }

    actualUncompressedTotal += content.length;
    if (actualUncompressedTotal > maxUncompressedBytes) {
      throw new Error(
        `ZIP/ZXP uncompressed size limit exceeded (max ${maxUncompressedBytes} bytes)`,
      );
    }
    files.set(entry.name, content);
  }

  return files;
}

async function openZipBundleReader(
  filePath: string,
  maxUncompressedBytes: number,
  maxEntries: number,
): Promise<BundleReader> {
  const info = await fs.stat(filePath);
  if (info.size > maxUncompressedBytes) {
    throw new Error(
      `ZIP/ZXP archive file size (${info.size} bytes) exceeds limit (${maxUncompressedBytes} bytes)`,
    );
  }
  const raw = await fs.readFile(filePath);
  const files = parseZipArchive(raw, maxUncompressedBytes, maxEntries);
  const sortedPaths = [...files.keys()].sort(compareCodeUnits);

  return {
    async listFiles(): Promise<string[]> {
      return [...sortedPaths];
    },
    async readFile(relPath: string): Promise<Buffer | null> {
      return files.get(relPath) ?? null;
    },
  };
}

async function openBundleReader(
  targetPath: string,
  opts: { maxUncompressedBytes?: number; maxEntries?: number } = {},
): Promise<{ reader: BundleReader; resolvedPath: string }> {
  if (typeof targetPath !== "string" || targetPath.trim().length === 0) {
    const err = new Error("targetPath must be a non-empty string") as NodeJS.ErrnoException;
    err.code = "EINVAL";
    throw err;
  }
  if (targetPath.includes("\0")) {
    const err = new Error("targetPath must not contain NUL bytes") as NodeJS.ErrnoException;
    err.code = "EINVAL";
    throw err;
  }

  const resolvedPath = path.resolve(targetPath);
  const targetStat = await fs.stat(resolvedPath);
  const maxUncompressedBytes = opts.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES;

  if (targetStat.isDirectory()) {
    return {
      reader: await openDirectoryBundleReader(resolvedPath),
      resolvedPath,
    };
  }
  if (targetStat.isFile()) {
    return {
      reader: await openZipBundleReader(resolvedPath, maxUncompressedBytes, maxEntries),
      resolvedPath,
    };
  }

  const err = new Error(
    `Target path '${resolvedPath}' is neither a directory nor a regular file`,
  ) as NodeJS.ErrnoException;
  err.code = "EINVAL";
  throw err;
}

// ---------------------------------------------------------------------------
// Minimal Pure-Node XML DOM Parser & Spec-Compliant C14N 1.0 / Exclusive C14N
// ---------------------------------------------------------------------------

interface XmlAttr {
  name: string;
  prefix: string;
  localName: string;
  value: string;
}

interface XmlElementNode {
  kind: "element";
  tagName: string;
  prefix: string;
  localName: string;
  namespaceURI: string;
  attrs: XmlAttr[];
  xmlnsDecls: Map<string, string>; // prefix ("" for default) -> URI
  inScopeNs: Map<string, string>; // inherited + declared prefix -> URI
  children: XmlNode[];
}

interface XmlTextNode {
  kind: "text";
  value: string;
}

interface XmlCommentNode {
  kind: "comment";
  value: string;
}

type XmlNode = XmlElementNode | XmlTextNode | XmlCommentNode;

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        const codePoint = entity.startsWith("#x")
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
        if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
          throw new Error(`Invalid XML character reference '&${entity};'`);
        }
        return String.fromCodePoint(codePoint);
      }
    }
  });
}

function splitQName(qname: string): { prefix: string; localName: string } {
  const idx = qname.indexOf(":");
  if (idx < 0) {
    return { prefix: "", localName: qname };
  }
  return { prefix: qname.slice(0, idx), localName: qname.slice(idx + 1) };
}

function parseXmlDocument(rawXml: string): XmlElementNode {
  // Normalize XML line endings per XML 1.0 §2.11 and strip UTF-8 BOM if present
  const xml = rawXml.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");

  // Fail-closed XXE / DTD prevention
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw new Error("XML DOCTYPE/ENTITY declarations are forbidden");
  }

  let pos = 0;
  const len = xml.length;
  const stack: XmlElementNode[] = [];
  let root: XmlElementNode | null = null;

  const isWs = (ch: string): boolean => ch === " " || ch === "\t" || ch === "\n" || ch === "\r";

  const skipWs = (): void => {
    while (pos < len && isWs(xml[pos]!)) {
      pos += 1;
    }
  };

  const readName = (): string => {
    const start = pos;
    while (pos < len && /[A-Za-z0-9_.:-]/.test(xml[pos]!)) {
      pos += 1;
    }
    if (pos === start) {
      throw new Error(`Malformed XML: expected identifier at offset ${pos}`);
    }
    return xml.slice(start, pos);
  };

  while (pos < len) {
    const lt = xml.indexOf("<", pos);
    if (lt < 0) {
      const trailing = xml.slice(pos);
      if (stack.length > 0) {
        stack[stack.length - 1]!.children.push({
          kind: "text",
          value: decodeXmlEntities(trailing),
        });
      } else if (trailing.trim().length > 0) {
        throw new Error("Malformed XML: unexpected trailing text outside root element");
      }
      break;
    }

    if (lt > pos) {
      const textChunk = xml.slice(pos, lt);
      if (stack.length > 0) {
        stack[stack.length - 1]!.children.push({
          kind: "text",
          value: decodeXmlEntities(textChunk),
        });
      } else if (textChunk.trim().length > 0) {
        throw new Error("Malformed XML: unexpected text before root element");
      }
    }
    pos = lt;

    // Comment <!-- ... -->
    if (xml.startsWith("<!--", pos)) {
      const end = xml.indexOf("-->", pos + 4);
      if (end < 0) {
        throw new Error("Malformed XML: unterminated comment");
      }
      if (stack.length > 0) {
        stack[stack.length - 1]!.children.push({
          kind: "comment",
          value: xml.slice(pos + 4, end),
        });
      }
      pos = end + 3;
      continue;
    }

    // CDATA <![CDATA[ ... ]]>
    if (xml.startsWith("<![CDATA[", pos)) {
      const end = xml.indexOf("]]>", pos + 9);
      if (end < 0) {
        throw new Error("Malformed XML: unterminated CDATA section");
      }
      if (stack.length === 0) {
        throw new Error("Malformed XML: CDATA outside root element");
      }
      stack[stack.length - 1]!.children.push({
        kind: "text",
        value: xml.slice(pos + 9, end),
      });
      pos = end + 3;
      continue;
    }

    // Processing instruction / XML declaration <? ... ?>
    if (xml.startsWith("<?", pos)) {
      const end = xml.indexOf("?>", pos + 2);
      if (end < 0) {
        throw new Error("Malformed XML: unterminated processing instruction");
      }
      pos = end + 2;
      continue;
    }

    // Closing tag </tag>
    if (xml.startsWith("</", pos)) {
      pos += 2;
      const closeName = readName();
      skipWs();
      if (xml[pos] !== ">") {
        throw new Error(`Malformed XML: expected '>' closing </${closeName}>`);
      }
      pos += 1;
      const openElem = stack.pop();
      if (!openElem || openElem.tagName !== closeName) {
        throw new Error(
          `Malformed XML: mismatched closing tag </${closeName}> (expected </${openElem?.tagName ?? "EOF"}>)`,
        );
      }
      continue;
    }

    // Opening tag <tag ...>
    pos += 1;
    const tagName = readName();
    const xmlnsDecls = new Map<string, string>();
    const rawAttrs: XmlAttr[] = [];
    const seenAttrNames = new Set<string>();
    let selfClosing = false;

    while (pos < len) {
      skipWs();
      if (xml.startsWith("/>", pos)) {
        selfClosing = true;
        pos += 2;
        break;
      }
      if (xml[pos] === ">") {
        pos += 1;
        break;
      }
      const attrName = readName();
      if (seenAttrNames.has(attrName)) {
        throw new Error(`Malformed XML: duplicate attribute '${attrName}' on <${tagName}>`);
      }
      seenAttrNames.add(attrName);

      skipWs();
      if (xml[pos] !== "=") {
        throw new Error(`Malformed XML: expected '=' after attribute '${attrName}'`);
      }
      pos += 1;
      skipWs();

      const quote = xml[pos];
      if (quote !== '"' && quote !== "'") {
        throw new Error(`Malformed XML: expected quoted value for attribute '${attrName}'`);
      }
      pos += 1;
      const valEnd = xml.indexOf(quote, pos);
      if (valEnd < 0) {
        throw new Error(`Malformed XML: unterminated attribute value for '${attrName}'`);
      }
      const attrValue = decodeXmlEntities(xml.slice(pos, valEnd));
      pos = valEnd + 1;

      if (attrName === "xmlns") {
        xmlnsDecls.set("", attrValue);
      } else if (attrName.startsWith("xmlns:")) {
        xmlnsDecls.set(attrName.slice(6), attrValue);
      } else {
        const { prefix, localName } = splitQName(attrName);
        rawAttrs.push({ name: attrName, prefix, localName, value: attrValue });
      }
    }

    const parent = stack.length > 0 ? stack[stack.length - 1]! : null;
    const inScopeNs = new Map<string, string>(
      parent ? parent.inScopeNs : [["xml", "http://www.w3.org/XML/1998/namespace"]],
    );
    for (const [nsPrefix, nsUri] of xmlnsDecls.entries()) {
      inScopeNs.set(nsPrefix, nsUri);
    }

    const { prefix, localName } = splitQName(tagName);
    const namespaceURI = inScopeNs.get(prefix) ?? "";

    const element: XmlElementNode = {
      kind: "element",
      tagName,
      prefix,
      localName,
      namespaceURI,
      attrs: rawAttrs,
      xmlnsDecls,
      inScopeNs,
      children: [],
    };

    if (parent !== null) {
      parent.children.push(element);
    } else {
      if (root !== null) {
        throw new Error("Malformed XML: multiple root elements");
      }
      root = element;
    }

    if (!selfClosing) {
      stack.push(element);
    }
  }

  if (stack.length > 0) {
    throw new Error(`Malformed XML: unclosed element <${stack[stack.length - 1]!.tagName}>`);
  }
  if (root === null) {
    throw new Error("Malformed XML: empty document");
  }
  return root;
}

function escapeC14nText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r/g, "&#xD;");
}

function escapeC14nAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/"/g, "&quot;")
    .replace(/\t/g, "&#x9;")
    .replace(/\n/g, "&#xA;")
    .replace(/\r/g, "&#xD;");
}

function canonicalizeElement(
  rootElem: XmlElementNode,
  mode: C14nMode,
  inclusivePrefixes: ReadonlySet<string> = new Set(),
): string {
  const serialize = (node: XmlNode, renderedNs: Map<string, string>): string => {
    if (node.kind === "text") {
      return escapeC14nText(node.value);
    }
    if (node.kind === "comment") {
      return mode.withComments ? `<!--${node.value}-->` : "";
    }

    const nextRenderedNs = new Map<string, string>(renderedNs);
    const nsToEmit: Array<[string, string]> = [];

    if (mode.exclusive) {
      const utilized = new Set<string>();
      utilized.add(node.prefix);
      for (const attr of node.attrs) {
        if (attr.prefix.length > 0) {
          utilized.add(attr.prefix);
        }
      }
      for (const inc of inclusivePrefixes) {
        if (node.inScopeNs.has(inc)) {
          utilized.add(inc);
        }
      }

      const sortedPrefixes = [...utilized].sort(compareCodeUnits);
      for (const pfx of sortedPrefixes) {
        if (pfx === "xml") {
          continue;
        }
        const uri = node.inScopeNs.get(pfx) ?? "";
        const prevUri = renderedNs.get(pfx) ?? "";
        if (uri !== prevUri) {
          nsToEmit.push([pfx, uri]);
          nextRenderedNs.set(pfx, uri);
        }
      }
    } else {
      const allPrefixes = new Set<string>([...node.inScopeNs.keys(), ...node.xmlnsDecls.keys()]);
      const sortedPrefixes = [...allPrefixes].sort(compareCodeUnits);
      for (const pfx of sortedPrefixes) {
        if (pfx === "xml") {
          continue;
        }
        const uri = node.inScopeNs.get(pfx) ?? "";
        const prevUri = renderedNs.get(pfx) ?? "";
        if (uri !== prevUri) {
          nsToEmit.push([pfx, uri]);
          nextRenderedNs.set(pfx, uri);
        }
      }
    }

    // Sort attributes by (namespaceURI, localName) per W3C C14N 1.0 §2.2
    const sortedAttrs = [...node.attrs].sort((a, b) => {
      const nsA = a.prefix.length > 0 ? (node.inScopeNs.get(a.prefix) ?? "") : "";
      const nsB = b.prefix.length > 0 ? (node.inScopeNs.get(b.prefix) ?? "") : "";
      const nsCmp = compareCodeUnits(nsA, nsB);
      if (nsCmp !== 0) {
        return nsCmp;
      }
      return compareCodeUnits(a.localName, b.localName);
    });

    let out = `<${node.tagName}`;
    for (const [pfx, uri] of nsToEmit) {
      const attrName = pfx.length === 0 ? "xmlns" : `xmlns:${pfx}`;
      out += ` ${attrName}="${escapeC14nAttr(uri)}"`;
    }
    for (const attr of sortedAttrs) {
      out += ` ${attr.name}="${escapeC14nAttr(attr.value)}"`;
    }
    out += ">";

    for (const child of node.children) {
      out += serialize(child, nextRenderedNs);
    }

    out += `</${node.tagName}>`;
    return out;
  };

  return serialize(rootElem, new Map<string, string>([["", ""]]));
}

// ---------------------------------------------------------------------------
// XML DOM Helpers for XMLDSig
// ---------------------------------------------------------------------------

function getAttr(elem: XmlElementNode, localName: string): string | null {
  const found = elem.attrs.find((a) => a.localName === localName && a.prefix === "");
  return found ? found.value : null;
}

function getDirectChildren(
  elem: XmlElementNode,
  localName: string,
  requiredNs?: string,
): XmlElementNode[] {
  const results: XmlElementNode[] = [];
  for (const child of elem.children) {
    if (child.kind !== "element") {
      continue;
    }
    if (child.localName !== localName) {
      continue;
    }
    if (
      requiredNs !== undefined &&
      child.namespaceURI !== "" &&
      child.namespaceURI !== requiredNs
    ) {
      continue;
    }
    results.push(child);
  }
  return results;
}

function getFirstDirectChild(
  elem: XmlElementNode,
  localName: string,
  requiredNs?: string,
): XmlElementNode | null {
  return getDirectChildren(elem, localName, requiredNs)[0] ?? null;
}

function getElementText(elem: XmlElementNode): string {
  let text = "";
  for (const child of elem.children) {
    if (child.kind === "text") {
      text += child.value;
    }
  }
  return text;
}

function findElementsByLocalName(
  root: XmlElementNode,
  localName: string,
  requiredNs?: string,
): XmlElementNode[] {
  const matches: XmlElementNode[] = [];
  const visit = (node: XmlElementNode): void => {
    if (
      node.localName === localName &&
      (requiredNs === undefined || node.namespaceURI === "" || node.namespaceURI === requiredNs)
    ) {
      matches.push(node);
    }
    for (const child of node.children) {
      if (child.kind === "element") {
        visit(child);
      }
    }
  };
  visit(root);
  return matches;
}

function findElementsById(root: XmlElementNode, idValue: string): XmlElementNode[] {
  const matches: XmlElementNode[] = [];
  const visit = (node: XmlElementNode): void => {
    if (
      getAttr(node, "Id") === idValue ||
      getAttr(node, "ID") === idValue ||
      getAttr(node, "id") === idValue
    ) {
      matches.push(node);
    }
    for (const child of node.children) {
      if (child.kind === "element") {
        visit(child);
      }
    }
  };
  visit(root);
  return matches;
}

function decodeStrictBase64(rawText: string, label: string): Buffer {
  const compact = rawText.replace(/\s+/g, "");
  if (compact.length === 0 || !STRICT_BASE64_RE.test(compact)) {
    throw new Error(`Invalid base64 encoding in ${label}`);
  }
  return Buffer.from(compact, "base64");
}

function wrapCertBase64AsPem(rawCertText: string): string {
  const compact = rawCertText.replace(/\s+/g, "");
  if (compact.length === 0 || !STRICT_BASE64_RE.test(compact)) {
    throw new Error("Invalid base64 in X509Certificate");
  }
  const lines: string[] = [];
  for (let i = 0; i < compact.length; i += 64) {
    lines.push(compact.slice(i, i + 64));
  }
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`;
}

function timingSafeDigestEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Extracts `ExtensionBundleVersion="..."` from a CEP `CSXS/manifest.xml` string.
 * Strips XML comments first so commented-out tags cannot spoof the version.
 */
export function parseCepManifestVersion(manifestXml: string): string | null {
  if (typeof manifestXml !== "string" || manifestXml.trim().length === 0) {
    return null;
  }
  const withoutComments = manifestXml.replace(/<!--[\s\S]*?-->/g, "");
  const openTagMatch = /<ExtensionManifest\b([\s\S]*?)>/i.exec(withoutComments);
  if (!openTagMatch?.[1]) {
    return null;
  }
  const attrMatch = /\bExtensionBundleVersion\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(openTagMatch[1]);
  const version = (attrMatch?.[1] ?? attrMatch?.[2] ?? "").trim();
  return version.length > 0 ? version : null;
}

/**
 * Computes a deterministic SHA-256 hex digest over all files inside an unpacked CEP
 * directory or `.zxp`/`.zip` archive, sorted by normalized POSIX relative paths.
 */
export async function computeBundleContentHash(dirOrZipPath: string): Promise<string> {
  const { reader } = await openBundleReader(dirOrZipPath);
  const files = await reader.listFiles();
  const hash = createHash("sha256");

  for (const relPath of files) {
    const content = await reader.readFile(relPath);
    if (content === null) {
      throw new Error(`Failed to read bundle entry '${relPath}'`);
    }
    const pathBuf = Buffer.from(relPath, "utf8");
    const framing = Buffer.alloc(12);
    framing.writeUInt32BE(pathBuf.length, 0);
    framing.writeBigUInt64BE(BigInt(content.length), 4);
    hash.update(framing);
    hash.update(pathBuf);
    hash.update(content);
  }

  return hash.digest("hex");
}

/**
 * Verifies a CEP bundle (unpacked directory or `.zxp`/`.zip` archive) using pure Node.js:
 * - Validates `CSXS/manifest.xml` and `META-INF/signatures.xml`
 * - Verifies SHA-256/384/512 file digests with `crypto.timingSafeEqual`
 * - Enforces completeness (every file outside `META-INF/` must be covered by a `<Reference>`)
 * - Verifies XMLDSig `<SignedInfo>` -> `<Manifest>` digest and X.509 cryptographic signature
 */
export async function verifyCepSignature(
  targetPath: string,
  opts: CepSignatureVerificationOptions = {},
): Promise<CepSignatureVerificationResult> {
  const requireXmlDsigCrypto = opts.requireXmlDsigCrypto ?? true;

  if (typeof targetPath !== "string" || targetPath.trim().length === 0) {
    const err = new Error("targetPath must be a non-empty path") as NodeJS.ErrnoException;
    err.code = "EINVAL";
    throw err;
  }
  if (targetPath.includes("\0")) {
    const err = new Error("targetPath must not contain NUL bytes") as NodeJS.ErrnoException;
    err.code = "EINVAL";
    throw err;
  }

  const resolvedPath = path.resolve(targetPath);
  // Let missing / unreadable target paths throw so callers / CLI can distinguish exit code 2
  const targetStat = await fs.stat(resolvedPath);
  if (!targetStat.isDirectory() && !targetStat.isFile()) {
    const err = new Error(
      `Target path '${resolvedPath}' is neither a directory nor a regular file`,
    ) as NodeJS.ErrnoException;
    err.code = "EINVAL";
    throw err;
  }

  const result: CepSignatureVerificationResult = {
    valid: false,
    targetPath: resolvedPath,
    bundleVersion: null,
    verifiedFileCount: 0,
    missingFiles: [],
    mismatchedFiles: [],
    unlistedFiles: [],
    xmlDsigValid: false,
    certificateSubject: null,
    errors: [],
  };

  let reader: BundleReader;
  try {
    const opened = await openBundleReader(resolvedPath, {
      maxUncompressedBytes: opts.maxUncompressedBytes,
      maxEntries: opts.maxEntries,
    });
    reader = opened.reader;
  } catch (err) {
    result.errors.push(err instanceof Error ? err.message : String(err));
    return result;
  }

  // 1. Check CSXS/manifest.xml
  const manifestBuf = await reader.readFile("CSXS/manifest.xml");
  if (manifestBuf === null) {
    result.errors.push("Missing CSXS/manifest.xml");
  } else {
    result.bundleVersion = parseCepManifestVersion(manifestBuf.toString("utf8"));
  }

  // 2. Check META-INF/signatures.xml
  const sigBuf = await reader.readFile("META-INF/signatures.xml");
  if (sigBuf === null) {
    result.errors.push("Missing META-INF/signatures.xml");
    return result;
  }

  // 3. Parse XML document safely
  let docRoot: XmlElementNode;
  try {
    docRoot = parseXmlDocument(sigBuf.toString("utf8"));
  } catch (err) {
    result.errors.push(
      `Failed to parse META-INF/signatures.xml: ${err instanceof Error ? err.message : String(err)}`,
    );
    return result;
  }

  const signatureElems = findElementsByLocalName(docRoot, "Signature", XMLDSIG_NS);
  if (signatureElems.length === 0) {
    result.errors.push("No XMLDSig <Signature> element found in META-INF/signatures.xml");
    return result;
  }
  if (signatureElems.length > 1) {
    result.errors.push(
      "Ambiguous multiple XMLDSig <Signature> elements in META-INF/signatures.xml",
    );
    return result;
  }
  const signatureElem = signatureElems[0]!;

  const signedInfoElem = getFirstDirectChild(signatureElem, "SignedInfo", XMLDSIG_NS);
  const signatureValueElem = getFirstDirectChild(signatureElem, "SignatureValue", XMLDSIG_NS);
  const keyInfoElem = getFirstDirectChild(signatureElem, "KeyInfo", XMLDSIG_NS);
  const objectElems = getDirectChildren(signatureElem, "Object", XMLDSIG_NS);

  if (!signedInfoElem) {
    result.errors.push("Missing <SignedInfo> in <Signature>");
    return result;
  }

  // Locate <Manifest> inside <Signature><Object>
  const manifestElems: XmlElementNode[] = [];
  for (const objElem of objectElems) {
    manifestElems.push(...getDirectChildren(objElem, "Manifest", XMLDSIG_NS));
  }
  if (manifestElems.length > 1) {
    result.errors.push("Ambiguous multiple <Manifest> elements in META-INF/signatures.xml");
    return result;
  }
  const manifestElem = manifestElems[0] ?? null;
  const manifestId = manifestElem ? getAttr(manifestElem, "Id") : null;

  // Collect file <Reference> entries from <Manifest> (or non-fragment refs in <SignedInfo> if no <Manifest>)
  const signedInfoRefs = getDirectChildren(signedInfoElem, "Reference", XMLDSIG_NS);
  const fileRefElems =
    manifestElem !== null
      ? getDirectChildren(manifestElem, "Reference", XMLDSIG_NS)
      : signedInfoRefs.filter((ref) => {
          const uri = getAttr(ref, "URI");
          return uri !== null && !uri.startsWith("#");
        });

  if (fileRefElems.length === 0) {
    result.errors.push("No file <Reference> entries found in META-INF/signatures.xml");
  }

  // 4. Verify every referenced file digest
  const coveredPaths = new Set<string>();
  for (const refElem of fileRefElems) {
    const rawUri = getAttr(refElem, "URI");
    if (!rawUri) {
      result.errors.push("Manifest <Reference> is missing URI attribute");
      continue;
    }

    let decodedPath: string;
    try {
      decodedPath = validateBundleRelativePath(
        decodeURIComponent(rawUri),
        `Reference URI '${rawUri}'`,
      );
    } catch (err) {
      result.errors.push(err instanceof Error ? err.message : String(err));
      continue;
    }

    if (decodedPath.startsWith("META-INF/")) {
      result.errors.push(`Invalid manifest Reference pointing into META-INF/: '${decodedPath}'`);
      continue;
    }

    if (coveredPaths.has(decodedPath)) {
      result.errors.push(`Duplicate manifest <Reference> for '${decodedPath}'`);
      continue;
    }
    coveredPaths.add(decodedPath);

    const digestMethodElem = getFirstDirectChild(refElem, "DigestMethod", XMLDSIG_NS);
    const digestValueElem = getFirstDirectChild(refElem, "DigestValue", XMLDSIG_NS);
    const digestAlgUri = digestMethodElem ? getAttr(digestMethodElem, "Algorithm") : null;
    const digestAlg = digestAlgUri ? ALLOWED_DIGEST_ALGORITHMS[digestAlgUri] : undefined;

    if (!digestAlg) {
      result.errors.push(
        `Unsupported or weak DigestMethod algorithm '${digestAlgUri ?? "(missing)"}' for '${decodedPath}'`,
      );
      continue;
    }
    if (!digestValueElem) {
      result.errors.push(`Missing <DigestValue> for '${decodedPath}'`);
      continue;
    }

    let expectedDigest: Buffer;
    try {
      expectedDigest = decodeStrictBase64(
        getElementText(digestValueElem),
        `DigestValue(${decodedPath})`,
      );
    } catch (err) {
      result.errors.push(err instanceof Error ? err.message : String(err));
      continue;
    }
    if (expectedDigest.length !== digestAlg.byteLength) {
      result.errors.push(
        `Invalid digest length for '${decodedPath}' (expected ${digestAlg.byteLength} bytes, got ${expectedDigest.length})`,
      );
      continue;
    }

    const fileBytes = await reader.readFile(decodedPath);
    if (fileBytes === null) {
      result.missingFiles.push(decodedPath);
      result.errors.push(`Referenced file missing from bundle: '${decodedPath}'`);
      continue;
    }

    const actualDigest = createHash(digestAlg.nodeHash).update(fileBytes).digest();
    if (!timingSafeDigestEqual(actualDigest, expectedDigest)) {
      result.mismatchedFiles.push(decodedPath);
      result.errors.push(`Digest mismatch for file '${decodedPath}'`);
      continue;
    }

    result.verifiedFileCount += 1;
  }

  // 5. Completeness check (anti-tampering): every file outside META-INF/ MUST be covered
  const allBundleFiles = await reader.listFiles();
  for (const relPath of allBundleFiles) {
    if (relPath.startsWith("META-INF/")) {
      continue;
    }
    if (!coveredPaths.has(relPath)) {
      result.unlistedFiles.push(relPath);
      result.errors.push(`Unlisted unsigned file outside META-INF/: '${relPath}'`);
    }
  }

  // 6. XMLDSig cryptographic signature verification
  const xmlDsigErrors: string[] = [];

  const c14nMethodElem = getFirstDirectChild(signedInfoElem, "CanonicalizationMethod", XMLDSIG_NS);
  const c14nAlgUri = c14nMethodElem ? getAttr(c14nMethodElem, "Algorithm") : null;
  const c14nMode = c14nAlgUri ? ALLOWED_C14N_ALGORITHMS[c14nAlgUri] : undefined;
  if (!c14nMode) {
    xmlDsigErrors.push(
      `Unsupported CanonicalizationMethod algorithm '${c14nAlgUri ?? "(missing)"}'`,
    );
  }

  const sigMethodElem = getFirstDirectChild(signedInfoElem, "SignatureMethod", XMLDSIG_NS);
  const sigAlgUri = sigMethodElem ? getAttr(sigMethodElem, "Algorithm") : null;
  const sigAlg = sigAlgUri ? ALLOWED_SIGNATURE_ALGORITHMS[sigAlgUri] : undefined;
  if (!sigAlg) {
    xmlDsigErrors.push(
      `Unsupported or weak SignatureMethod algorithm '${sigAlgUri ?? "(missing)"}'`,
    );
  }

  // Verify every fragment <Reference URI="#..."> inside <SignedInfo>
  if (signedInfoRefs.length === 0) {
    xmlDsigErrors.push("<SignedInfo> contains no <Reference> elements");
  }
  let manifestCoveredBySignedInfo = false;
  for (const refElem of signedInfoRefs) {
    const uri = getAttr(refElem, "URI");
    if (!uri) {
      xmlDsigErrors.push("<SignedInfo><Reference> is missing URI attribute");
      continue;
    }
    if (!uri.startsWith("#")) {
      if (manifestElem !== null) {
        xmlDsigErrors.push(
          `Unexpected non-fragment <SignedInfo><Reference URI="${uri}"> alongside <Manifest>`,
        );
      }
      continue;
    }

    const targetId = uri.slice(1);
    if (targetId.length === 0) {
      xmlDsigErrors.push("Empty fragment URI '#' in <SignedInfo><Reference>");
      continue;
    }

    const targets = findElementsById(docRoot, targetId);
    if (targets.length === 0) {
      xmlDsigErrors.push(`SignedInfo reference target '#${targetId}' not found`);
      continue;
    }
    if (targets.length > 1) {
      xmlDsigErrors.push(`Ambiguous duplicate Id='${targetId}' in META-INF/signatures.xml`);
      continue;
    }
    const targetElem = targets[0]!;

    const digestMethodElem = getFirstDirectChild(refElem, "DigestMethod", XMLDSIG_NS);
    const digestValueElem = getFirstDirectChild(refElem, "DigestValue", XMLDSIG_NS);
    const digestAlgUri = digestMethodElem ? getAttr(digestMethodElem, "Algorithm") : null;
    const digestAlg = digestAlgUri ? ALLOWED_DIGEST_ALGORITHMS[digestAlgUri] : undefined;
    if (!digestAlg) {
      xmlDsigErrors.push(
        `Unsupported or weak DigestMethod '${digestAlgUri ?? "(missing)"}' for SignedInfo ref '${uri}'`,
      );
      continue;
    }
    if (!digestValueElem) {
      xmlDsigErrors.push(`Missing <DigestValue> for SignedInfo ref '${uri}'`);
      continue;
    }

    // Determine transform C14N mode
    let refC14nMode: C14nMode = c14nMode ?? { exclusive: false, withComments: false };
    const inclusivePrefixes = new Set<string>();
    const transformsElem = getFirstDirectChild(refElem, "Transforms", XMLDSIG_NS);
    if (transformsElem) {
      const transformElems = getDirectChildren(transformsElem, "Transform", XMLDSIG_NS);
      for (const tr of transformElems) {
        const trAlg = getAttr(tr, "Algorithm");
        const parsedMode = trAlg ? ALLOWED_C14N_ALGORITHMS[trAlg] : undefined;
        if (!parsedMode) {
          xmlDsigErrors.push(
            `Unsupported XMLDSig Transform algorithm '${trAlg ?? "(missing)"}' for '${uri}'`,
          );
        } else {
          refC14nMode = parsedMode;
          const incElem = getFirstDirectChild(tr, "InclusiveNamespaces");
          const prefixList = incElem ? getAttr(incElem, "PrefixList") : null;
          if (prefixList) {
            for (const pfx of prefixList.trim().split(/\s+/)) {
              if (pfx === "#default") {
                inclusivePrefixes.add("");
              } else if (pfx.length > 0) {
                inclusivePrefixes.add(pfx);
              }
            }
          }
        }
      }
    }

    let expectedRefDigest: Buffer;
    try {
      expectedRefDigest = decodeStrictBase64(getElementText(digestValueElem), `SignedInfo(${uri})`);
    } catch (err) {
      xmlDsigErrors.push(err instanceof Error ? err.message : String(err));
      continue;
    }

    const c14nTarget = canonicalizeElement(targetElem, refC14nMode, inclusivePrefixes);
    const actualRefDigest = createHash(digestAlg.nodeHash)
      .update(Buffer.from(c14nTarget, "utf8"))
      .digest();

    if (!timingSafeDigestEqual(actualRefDigest, expectedRefDigest)) {
      xmlDsigErrors.push(`SignedInfo reference digest mismatch for '${uri}'`);
      continue;
    }

    if (manifestElem !== null && targetElem === manifestElem) {
      manifestCoveredBySignedInfo = true;
    }
  }

  if (manifestElem !== null && !manifestCoveredBySignedInfo) {
    xmlDsigErrors.push(
      `Manifest${manifestId ? ` (#${manifestId})` : ""} is not covered by a verified <SignedInfo> reference`,
    );
  }

  // Extract signing certificate from <KeyInfo><X509Data><X509Certificate>
  let x509: X509Certificate | null = null;
  if (!keyInfoElem) {
    xmlDsigErrors.push("Missing <KeyInfo> in <Signature>");
  } else {
    const x509DataElem = getFirstDirectChild(keyInfoElem, "X509Data", XMLDSIG_NS);
    const certElem = x509DataElem
      ? getFirstDirectChild(x509DataElem, "X509Certificate", XMLDSIG_NS)
      : null;
    if (!certElem) {
      xmlDsigErrors.push("Missing <X509Certificate> inside <KeyInfo><X509Data>");
    } else {
      try {
        const pem = wrapCertBase64AsPem(getElementText(certElem));
        x509 = new X509Certificate(pem);
        result.certificateSubject = x509.subject || null;
      } catch (err) {
        xmlDsigErrors.push(
          `Failed to parse X.509 signing certificate: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  // Verify cryptographic signature over canonicalized <SignedInfo>
  if (!signatureValueElem) {
    xmlDsigErrors.push("Missing <SignatureValue> in <Signature>");
  } else if (x509 !== null && c14nMode !== undefined && sigAlg !== undefined) {
    try {
      const signatureBytes = decodeStrictBase64(
        getElementText(signatureValueElem),
        "SignatureValue",
      );
      const inclusivePrefixes = new Set<string>();
      if (c14nMethodElem) {
        const incElem = getFirstDirectChild(c14nMethodElem, "InclusiveNamespaces");
        const prefixList = incElem ? getAttr(incElem, "PrefixList") : null;
        if (prefixList) {
          for (const pfx of prefixList.trim().split(/\s+/)) {
            if (pfx === "#default") {
              inclusivePrefixes.add("");
            } else if (pfx.length > 0) {
              inclusivePrefixes.add(pfx);
            }
          }
        }
      }

      const expectedKeyType = sigAlg.kind === "rsa" ? "rsa" : "ec";
      const actualKeyType = x509.publicKey.asymmetricKeyType;
      if (actualKeyType !== expectedKeyType) {
        xmlDsigErrors.push(
          `Signing certificate key type '${actualKeyType ?? "unknown"}' does not match SignatureMethod '${sigAlgUri}' (expected '${expectedKeyType}')`,
        );
      } else {
        const c14nSignedInfo = canonicalizeElement(signedInfoElem, c14nMode, inclusivePrefixes);
        const verifyKey =
          sigAlg.kind === "ecdsa"
            ? { key: x509.publicKey, dsaEncoding: "ieee-p1363" as const }
            : x509.publicKey;

        const sigVerified = cryptoVerify(
          sigAlg.nodeHash,
          Buffer.from(c14nSignedInfo, "utf8"),
          verifyKey,
          signatureBytes,
        );
        if (!sigVerified) {
          xmlDsigErrors.push("XMLDSig cryptographic signature verification failed");
        }
      }
    } catch (err) {
      xmlDsigErrors.push(
        `XMLDSig signature verification error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (xmlDsigErrors.length === 0) {
    result.xmlDsigValid = true;
  } else if (requireXmlDsigCrypto) {
    result.errors.push(...xmlDsigErrors);
  }

  result.valid =
    result.errors.length === 0 &&
    result.missingFiles.length === 0 &&
    result.mismatchedFiles.length === 0 &&
    result.unlistedFiles.length === 0 &&
    (requireXmlDsigCrypto ? result.xmlDsigValid : true);

  return result;
}
