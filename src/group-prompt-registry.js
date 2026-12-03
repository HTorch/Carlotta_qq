import fs from 'node:fs/promises';
import path from 'node:path';
import { readRoleDocument } from './role-document.js';

const MAX_PROMPT_CHARS = 4000;
const MAX_FILE_PROMPT_CHARS = 50000;
const GROUP_ID_PATTERN = /^\d{5,12}$/u;

function validatePromptText(prompt) {
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    throw new Error('group prompt must be a non-empty string');
  }

  if (Array.from(prompt).length > MAX_PROMPT_CHARS) {
    throw new Error(`group prompt must be at most ${MAX_PROMPT_CHARS} characters`);
  }

  return prompt;
}

function normalizeSnapshot(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('group prompt config must be an object');
  }

  const groups = value.groups ?? {};
  if (groups === null || typeof groups !== 'object' || Array.isArray(groups)) {
    throw new Error('group prompt groups must be an object');
  }

  const normalized = {};
  for (const [groupId, prompt] of Object.entries(groups)) {
    if (!GROUP_ID_PATTERN.test(groupId)) {
      throw new Error(`invalid group prompt id: ${groupId}`);
    }

    normalized[groupId] = validatePromptText(prompt);
  }

  return normalized;
}

export class GroupPromptRegistry {
  constructor({ filePath, roleDirectory = path.join(path.dirname(filePath), '..', 'role') }) {
    this.filePath = filePath;
    this.roleDirectory = roleDirectory;
    this.prompts = new Map();
    this.rolePrompts = new Map();
    this.writeQueue = Promise.resolve();
  }

  get(groupId) {
    const key = String(groupId);
    return this.rolePrompts.get(key) ?? this.prompts.get(key) ?? null;
  }

  getPrompt(groupId) {
    return this.get(groupId);
  }

  async initialize() {
    await this.reloadFromDisk();
  }

  async reloadFromDisk() {
    try {
      const content = await fs.readFile(this.filePath, 'utf8');
      const snapshot = normalizeSnapshot(JSON.parse(content));
      const roleSnapshot = await this.loadRoleFiles();
      this.replaceSnapshot(snapshot);
      this.rolePrompts = new Map(Object.entries(roleSnapshot));
      return { ok: true };
    } catch (error) {
      if (error?.code === 'ENOENT') {
        try {
          const snapshot = {};
          const roleSnapshot = await this.loadRoleFiles();
          this.replaceSnapshot(snapshot);
          this.rolePrompts = new Map(Object.entries(roleSnapshot));
          return { ok: true };
        } catch (roleError) {
          return { ok: false, error: roleError };
        }
      }

      return { ok: false, error };
    }
  }

  async loadRoleFiles() {
    const snapshot = {};
    let groupEntries;
    try {
      groupEntries = await fs.readdir(this.roleDirectory, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return snapshot;
      throw error;
    }
    for (const groupEntry of groupEntries) {
      if (!groupEntry.isDirectory() || !GROUP_ID_PATTERN.test(groupEntry.name)) continue;
      const groupDirectory = path.join(this.roleDirectory, groupEntry.name);
      const files = (await fs.readdir(groupDirectory, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && !entry.name.startsWith('~$') && /\.(md|docx)$/iu.test(entry.name))
        .map((entry) => entry.name)
        .sort();
      if (files.length > 1) {
        throw new Error(`group ${groupEntry.name} must have only one role file (.md or .docx)`);
      }
      if (files.length === 0) continue;
      const markdown = await readRoleDocument(path.join(groupDirectory, files[0]));
      if (!markdown.trim() || Array.from(markdown).length > MAX_FILE_PROMPT_CHARS) {
        throw new Error(`role document for group ${groupEntry.name} must be non-empty and at most ${MAX_FILE_PROMPT_CHARS} characters`);
      }
      snapshot[groupEntry.name] = markdown;
    }
    return snapshot;
  }

  async set(groupId, prompt) {
    const normalizedGroupId = String(groupId);
    if (!GROUP_ID_PATTERN.test(normalizedGroupId)) {
      throw new Error(`invalid group prompt id: ${normalizedGroupId}`);
    }

    const normalizedPrompt = validatePromptText(prompt);
    await this.enqueueWrite(() => {
      const next = this.getSnapshot();
      next[normalizedGroupId] = normalizedPrompt;
      return this.persistSnapshot(next);
    });
  }

  async clear(groupId) {
    const normalizedGroupId = String(groupId);
    if (!GROUP_ID_PATTERN.test(normalizedGroupId)) {
      throw new Error(`invalid group prompt id: ${normalizedGroupId}`);
    }

    await this.enqueueWrite(() => {
      const next = this.getSnapshot();
      delete next[normalizedGroupId];
      return this.persistSnapshot(next);
    });
  }

  replaceSnapshot(snapshot) {
    this.prompts = new Map(Object.entries(snapshot));
  }

  getSnapshot() {
    return Object.fromEntries(this.prompts.entries());
  }

  async enqueueWrite(operation) {
    const nextOperation = this.writeQueue.then(operation);
    this.writeQueue = nextOperation.catch(() => {});
    await nextOperation;
  }

  async persistSnapshot(snapshot) {
    const normalizedSnapshot = normalizeSnapshot({ groups: snapshot });
    const directory = path.dirname(this.filePath);
    const temporaryPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(temporaryPath, `${JSON.stringify({ groups: normalizedSnapshot }, null, 2)}\n`, 'utf8');

    try {
      await fs.rename(temporaryPath, this.filePath);
    } catch (error) {
      await fs.rm(temporaryPath, { force: true }).catch(() => {});
      throw error;
    }

    this.replaceSnapshot(normalizedSnapshot);
  }
}
