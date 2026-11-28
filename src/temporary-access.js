import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { OverwriteType, PermissionFlagsBits, Routes } from 'discord.js';
import { captchaDataRoot } from './data-directory.js';

const controlledBits = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.Connect;
const denyReason = 'Временные права на время голосовой проверки';
const restoreReason = 'Восстановление прав после голосовой проверки';

function savedBits(value) {
  return typeof value === 'string' && /^\d+$/.test(value) && (BigInt(value) & ~controlledBits) === 0n;
}

export class TemporaryVoiceAccess {
  #target;
  #journal;
  #temporaryJournal;
  #records = new Map();
  #loaded;
  #writes = Promise.resolve();
  #operations = new Map();
  #closing = false;

  constructor(target) {
    this.#target = target;
    this.#journal = join(captchaDataRoot, `.voice-captcha-access-${target.id}.json`);
    this.#temporaryJournal = `${this.#journal}.tmp`;
  }

  #load() {
    this.#loaded ??= this.#readJournal();
    return this.#loaded;
  }

  async #readJournal() {
    let records;
    try {
      records = JSON.parse(await readFile(this.#journal, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (!records || typeof records !== 'object' || Array.isArray(records)) {
      throw new Error('Повреждён журнал временных прав голосового канала.');
    }
    for (const [userId, record] of Object.entries(records)) {
      if (!/^\d{17,20}$/.test(userId) || typeof record?.existed !== 'boolean'
        || !savedBits(record.allow) || !savedBits(record.deny) || (BigInt(record.allow) & BigInt(record.deny)) !== 0n) {
        throw new Error('Повреждён журнал временных прав голосового канала.');
      }
    }
    this.#records = new Map(Object.entries(records));
  }

  #save(userId, record) {
    const write = this.#writes.then(async () => {
      const next = new Map(this.#records);
      if (record) next.set(userId, record);
      else next.delete(userId);
      // Запись в журнале должна пережить остановку между сохранением и запросом к Discord.
      await writeFile(this.#temporaryJournal, JSON.stringify(Object.fromEntries(next)) + '\n', { mode: 0o600, flush: true });
      await rename(this.#temporaryJournal, this.#journal);
      this.#records = next;
    });
    this.#writes = write.catch(() => {});
    return write;
  }

  #run(userId, operation) {
    const previous = this.#operations.get(userId) ?? Promise.resolve();
    const pending = previous.catch(() => {}).then(async () => {
      await this.#load();
      return operation();
    });
    this.#operations.set(userId, pending);
    return pending.finally(() => {
      if (this.#operations.get(userId) === pending) this.#operations.delete(userId);
    });
  }

  async #readOverwrite(userId) {
    const channel = await this.#target.guild.channels.fetch(this.#target.id, { force: true });
    const overwrite = channel.permissionOverwrites.cache.get(userId);
    return { existed: Boolean(overwrite), allow: overwrite?.allow.bitfield ?? 0n, deny: overwrite?.deny.bitfield ?? 0n };
  }

  #writeOverwrite(userId, allow, deny, reason) {
    return this.#target.client.rest.put(Routes.channelPermission(this.#target.id, userId), {
      body: { type: OverwriteType.Member, allow: allow.toString(), deny: deny.toString() }, reason,
    });
  }

  async hide(userId) {
    if (this.#closing) throw new Error('Бот завершает работу и восстанавливает права.');
    return this.#run(userId, async () => {
      const { existed, allow, deny } = await this.#readOverwrite(userId);
      if ((allow & controlledBits) === 0n && (deny & controlledBits) === controlledBits) return;
      if (!this.#records.has(userId)) {
        await this.#save(userId, {
          existed, allow: (allow & controlledBits).toString(), deny: (deny & controlledBits).toString(),
        });
      }
      await this.#writeOverwrite(userId, allow & ~controlledBits, deny | controlledBits, denyReason);
    });
  }

  async restore(userId) {
    return this.#run(userId, async () => {
      const record = this.#records.get(userId);
      if (!record) return false;

      const current = await this.#readOverwrite(userId);
      const allow = (current.allow & ~controlledBits) | BigInt(record.allow);
      const deny = (current.deny & ~controlledBits) | BigInt(record.deny);
      if (current.existed && !record.existed && allow === 0n && deny === 0n) {
        await this.#target.client.rest.delete(Routes.channelPermission(this.#target.id, userId), { reason: restoreReason });
      } else if (allow !== current.allow || deny !== current.deny) {
        await this.#writeOverwrite(userId, allow, deny, restoreReason);
      }
      await this.#save(userId, null);
      return true;
    });
  }

  async #restoreMembers(userIds) {
    const results = await Promise.allSettled([...userIds].map((userId) => this.restore(userId)));
    const failures = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
    if (failures.length > 0) {
      throw new AggregateError(failures, `Не удалось восстановить временные права (${failures.length}). ${failures[0].message}`);
    }
  }

  async recover(isWaiting) {
    await this.#load();
    await this.#restoreMembers([...this.#records.keys()].filter((userId) => !isWaiting(userId)));
  }

  async restoreAll() {
    this.#closing = true;
    await this.#load();
    await this.#restoreMembers(new Set([...this.#records.keys(), ...this.#operations.keys()]));
  }
}
