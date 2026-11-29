import { randomInt, randomUUID } from 'node:crypto';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from 'discord.js';
import { columns, createCaptcha } from './captcha.js';

const challengeLifetime = 90_000;
const retryDelay = 5_000;
const returnEventTimeout = 30_000;
const buttonPrefix = 'voice-captcha:';
const noMentions = { parse: [] };

function button(id, label, style) {
  return new ButtonBuilder().setCustomId(buttonPrefix + id).setLabel(label).setStyle(style);
}

function selectionButtons(challenge, selected) {
  const rows = [];
  for (let start = 1; start <= challenge.tileCount; start += columns) {
    const row = new ActionRowBuilder();
    for (let tile = start; tile < start + columns; tile++) {
      const marked = selected.has(tile);
      row.addComponents(button(
        `tile:${challenge.id}:${tile}`, marked ? `${tile} ✓` : String(tile),
        marked ? ButtonStyle.Primary : ButtonStyle.Secondary,
      ));
    }
    rows.push(row);
  }
  rows.push(new ActionRowBuilder().addComponents(
    button(`submit:${challenge.id}`, 'Проверить выбор', ButtonStyle.Success).setDisabled(selected.size === 0),
  ));
  return rows;
}

function boardMessage(userId, prompt, challenge, image, isRepeat) {
  const heading = isRepeat ? 'Верно. Пройдите ещё одну проверку.' : '';
  return {
    content: [`<@${userId}>${heading ? ` ${heading}` : ''}`, `**${prompt}**`,
      `Отметьте номера картинок и нажмите «Проверить выбор». У вас ${challengeLifetime / 1000} секунд.`].join('\n'),
    components: selectionButtons(challenge, challenge.selected),
    files: [{ attachment: image, name: 'captcha.png', description: `Картинки с номерами от 1 до ${challenge.tileCount}` }],
  };
}

function retryMessage(userId, challenge, text) {
  return {
    content: `<@${userId}> ${text}`,
    components: [new ActionRowBuilder().addComponents(button(`retry:${challenge.id}`, 'Новая капча', ButtonStyle.Primary))],
  };
}

function replyPrivately(interaction, content) {
  return interaction.reply({ content, flags: MessageFlags.Ephemeral });
}

async function deleteNotice(notice) {
  try {
    await notice.delete();
  } catch (error) {
    if (error.code !== 10008) console.error('Не удалось удалить сообщение с капчей.', error.message);
  }
}

export class VoiceVerification {
  #sessions = new Map();
  #cooldowns = new Map();
  #voiceUpdates = new Map();
  #approvedReturns = new Map();
  #stopping = false;

  constructor(lobby, target, noticeChannel, images, roleIds, temporaryAccess) {
    this.lobby = lobby;
    this.target = target;
    this.noticeChannel = noticeChannel;
    this.images = images;
    this.roleIds = Array.isArray(roleIds) ? roleIds : roleIds ? [roleIds] : [];
    this.temporaryAccess = temporaryAccess;
  }

  #voiceStateIn(userId, channelId) {
    const state = this.lobby.guild.voiceStates.cache.get(userId);
    return state?.channelId === channelId ? state : undefined;
  }

  #mustVerify(member) {
    return !member.user.bot && (this.roleIds.length === 0 || this.roleIds.some((id) => member.roles.cache.has(id)));
  }

  async syncLobby() {
    if (this.#stopping) return;
    await this.temporaryAccess?.recover((userId) => this.#voiceUpdates.has(userId) || Boolean(this.#voiceStateIn(userId, this.lobby.id)));
    if (this.#stopping) return;
    for (const userId of this.#sessions.keys()) {
      if (!this.#voiceStateIn(userId, this.lobby.id)) this.#endSession(userId);
    }
    const lobbyStates = this.lobby.guild.voiceStates.cache.filter((state) => state.channelId === this.lobby.id);
    await Promise.all(lobbyStates.map((state) => this.#startSession(state.id)));
  }

  async onVoiceStateUpdate(oldState, newState) {
    if (this.#stopping || newState.guild.id !== this.lobby.guild.id || oldState.channelId === newState.channelId) return;
    const { id: userId, channelId } = newState;
    const fromLobby = oldState.channelId === this.lobby.id;
    const fromTarget = oldState.channelId === this.target.id;
    const approvedReturn = this.#approvedReturns.delete(userId) && fromLobby;
    if (fromLobby) this.#endSession(userId);

    const pending = this.#voiceUpdates.get(userId);
    const current = () => !this.#stopping && this.#voiceUpdates.get(userId) === update;
    const update = Promise.resolve(pending).catch(() => {}).then(async () => {
      const leftVerification = fromLobby || (fromTarget && channelId !== this.lobby.id);
      if (leftVerification) await this.temporaryAccess?.restore(userId);
      if (!current()) return;
      if (channelId === this.lobby.id) {
        await this.#startSession(userId);
      } else if (this.roleIds.length > 0 && channelId === this.target.id && !approvedReturn) {
        await this.#redirectToLobby(userId, current);
      }
    });
    this.#voiceUpdates.set(userId, update);
    try {
      await update;
    } finally {
      if (this.#voiceUpdates.get(userId) === update) this.#voiceUpdates.delete(userId);
    }
  }

  async stop() {
    this.#stopping = true;
    await Promise.allSettled([
      ...this.#voiceUpdates.values(),
      ...[...this.#sessions.values()].map((session) => session.updates),
    ]);
    await this.temporaryAccess?.restoreAll();
  }

  async #redirectToLobby(userId, isCurrent) {
    const state = this.#voiceStateIn(userId, this.target.id);
    if (!state) return;

    let hidingAttempted = false;
    let moved = false;
    try {
      const member = state.member ?? await this.lobby.guild.members.fetch(userId);
      if (!isCurrent() || !this.#mustVerify(member)) return;
      if (this.temporaryAccess) {
        hidingAttempted = true;
        await this.temporaryAccess.hide(userId);
      }
      const current = this.#voiceStateIn(userId, this.target.id);
      if (!isCurrent() || !current) return;
      await current.setChannel(this.lobby.id, 'Нужна голосовая проверка');
      moved = true;
    } catch (error) {
      console.error('Не удалось перевести участника в комнату проверки.', error.message);
    } finally {
      if (hidingAttempted && !moved && !this.#voiceStateIn(userId, this.lobby.id)) {
        await this.temporaryAccess.restore(userId);
      }
    }
  }

  #endSession(userId) {
    const session = this.#sessions.get(userId);
    this.#sessions.delete(userId);
    if (session?.notice) void deleteNotice(session.notice);
  }

  #newBoard(userId, session, isRepeat = false) {
    const { answer, image, tileCount } = createCaptcha(session.images);
    const challenge = { id: randomUUID(), answer, tileCount, selected: new Set(), expiresAt: Date.now() + challengeLifetime };
    return { challenge, message: boardMessage(userId, session.images.prompt, challenge, image, isRepeat) };
  }

  #waitSeconds(userId) {
    return Math.max(0, Math.ceil(((this.#cooldowns.get(userId) ?? 0) - Date.now()) / 1000));
  }

  async #startSession(userId) {
    const state = this.#voiceStateIn(userId, this.lobby.id);
    if (!state || this.#sessions.has(userId) || (state.member && !this.#mustVerify(state.member))) return;

    const images = this.images.pool ? this.images.pool[randomInt(this.images.pool.length)] : this.images;
    const session = { notice: null, challenge: null, updates: Promise.resolve(), images, didRepeat: false };
    this.#sessions.set(userId, session);
    try {
      const member = state.member ?? await this.lobby.guild.members.fetch(userId);
      if (this.#sessions.get(userId) !== session) return;
      if (!this.#mustVerify(member)) {
        this.#endSession(userId);
        return;
      }

      const seconds = this.#waitSeconds(userId);
      let message;
      if (seconds > 0) {
        session.challenge = { id: randomUUID() };
        message = retryMessage(userId, session.challenge, `Новая попытка через ${seconds} сек.`);
      } else {
        const board = this.#newBoard(userId, session);
        session.challenge = board.challenge;
        message = board.message;
      }
      const notice = await this.noticeChannel.send({ ...message, allowedMentions: { parse: [], users: [userId] } });

      if (this.#sessions.get(userId) === session) {
        session.notice = notice;
      } else {
        await deleteNotice(notice);
      }
    } catch (error) {
      if (this.#sessions.get(userId) === session) this.#endSession(userId);
      console.error('Не удалось отправить капчу.', error.message);
    }
  }

  async onInteraction(interaction) {
    if (this.#stopping || !interaction.isButton() || !interaction.customId.startsWith(buttonPrefix)) return;
    if (interaction.guildId !== this.lobby.guild.id) return;

    const userId = interaction.user.id;
    const [action, challengeId, tile] = interaction.customId.slice(buttonPrefix.length).split(':');
    const session = this.#sessions.get(userId);
    if (!session || session.challenge?.id !== challengeId || !this.#voiceStateIn(userId, this.lobby.id)) {
      await replyPrivately(interaction, 'Эта капча уже закрыта или выдана другому участнику.');
      return;
    }

    // Discord требует быстро подтвердить каждый клик, даже если предыдущий ещё меняет сообщение.
    const acknowledged = interaction.deferUpdate().then(() => true, (error) => {
      console.error('Не удалось подтвердить нажатие.', error.message);
      return false;
    });
    const update = session.updates.then(async () => {
      if (!await acknowledged || this.#sessions.get(userId) !== session || session.challenge?.id !== challengeId) return;
      await this.#applyAction(interaction, session, action, Number(tile));
    });
    session.updates = update.catch(() => {});
    await update;
  }

  async #applyAction(interaction, session, action, tile) {
    const userId = interaction.user.id;
    const challenge = session.challenge;
    if (!challenge.answer) {
      if (action !== 'retry') return;
      const seconds = this.#waitSeconds(userId);
      if (seconds > 0) {
        await interaction.followUp({ content: `Новая попытка через ${seconds} сек.`, flags: MessageFlags.Ephemeral });
        return;
      }
      const board = this.#newBoard(userId, session);
      await interaction.editReply({ ...board.message, allowedMentions: noMentions, attachments: [] });
      session.challenge = board.challenge;
      return;
    }

    if (challenge.expiresAt <= Date.now()) {
      await this.#allowRetry(interaction, session, 'Время вышло. Нажмите «Новая капча».');
      return;
    }
    if (action === 'tile' && Number.isInteger(tile) && tile >= 1 && tile <= challenge.tileCount) {
      const selected = new Set(challenge.selected);
      if (!selected.delete(tile)) selected.add(tile);
      await interaction.editReply({ components: selectionButtons(challenge, selected) });
      challenge.selected = selected;
    }
    if (action === 'submit' && challenge.selected.size > 0) await this.#submit(interaction, session);
  }

  async #allowRetry(interaction, session, text) {
    const retry = { id: randomUUID() };
    await interaction.editReply({
      ...retryMessage(interaction.user.id, retry, text), allowedMentions: noMentions, attachments: [],
    });
    session.challenge = retry;
  }

  async #submit(interaction, session) {
    const userId = interaction.user.id;
    const { answer, selected } = session.challenge;
    if (this.#waitSeconds(userId) > 0 || selected.size !== answer.size || [...selected].some((tile) => !answer.has(tile))) {
      if (this.#waitSeconds(userId) === 0) {
        const until = Date.now() + retryDelay;
        this.#cooldowns.set(userId, until);
        setTimeout(() => {
          if (this.#cooldowns.get(userId) === until) this.#cooldowns.delete(userId);
        }, retryDelay).unref();
      }
      await this.#allowRetry(interaction, session, `Часть картинок выбрана неверно. Новая попытка через ${this.#waitSeconds(userId)} сек.`);
      return;
    }

    if (!this.#voiceStateIn(userId, this.lobby.id)) return;
    const { repeatChance } = session.images;
    if (!session.didRepeat && repeatChance > 0 && randomInt(100) < repeatChance) {
      const board = this.#newBoard(userId, session, true);
      await interaction.editReply({ ...board.message, allowedMentions: noMentions, attachments: [] });
      session.challenge = board.challenge;
      session.didRepeat = true;
      return;
    }
    // Событие о возврате может прийти раньше ответа на запрос перемещения.
    const approval = this.roleIds.length > 0 ? Symbol() : undefined;
    if (approval) this.#approvedReturns.set(userId, approval);
    let restored = false;
    let moved = false;
    try {
      if (this.temporaryAccess) restored = await this.temporaryAccess.restore(userId);
      const state = this.#voiceStateIn(userId, this.lobby.id);
      if (!state || this.#sessions.get(userId) !== session) return;
      await state.setChannel(this.target.id, 'Пройдена голосовая проверка');
      moved = true;
    } catch (error) {
      console.error('Не удалось перевести участника после проверки.', error.message);
      if (this.#sessions.get(userId) === session) {
        if (restored) {
          await this.temporaryAccess.hide(userId).catch((hideError) => console.error('Не удалось скрыть канал повторно.', hideError.message));
        }
        await this.#allowRetry(interaction, session, 'Проверка пройдена, но перевод не удался. Попробуйте снова.');
      }
      return;
    } finally {
      if (!moved && approval && this.#approvedReturns.get(userId) === approval) this.#approvedReturns.delete(userId);
    }

    if (approval && this.#approvedReturns.get(userId) === approval) {
      setTimeout(() => {
        if (this.#approvedReturns.get(userId) === approval) this.#approvedReturns.delete(userId);
      }, returnEventTimeout).unref();
    }
    if (this.#sessions.get(userId) === session) this.#endSession(userId);
    await interaction.followUp({ content: `Проверка пройдена. Вы в <#${this.target.id}>.`, flags: MessageFlags.Ephemeral });
  }
}
