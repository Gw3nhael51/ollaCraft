const { askOllamaChat } = require('./ollama');
const { getDimension } = require('../core/progress');
const { countItem, getQuestRequirement } = require('../perception/inventory');

const CHAT_HISTORY_LIMIT = 6;
const DEFAULT_CHAT_COOLDOWN_MS = 1500;
const CHAT_REPLY_MAX_LENGTH = 200;

const MOVEMENT_OR_PLACE_HINT = /\b(aller|va|vas|file|rends|rend|viens|dirige|marche|bouge|rejoins|coord|coordonnées|position|village|portail|base)\b|\b(?:en|vers|au|aux)\s+-?\d/i;
const STRICT_MOVEMENT_HINT = /\b(aller|va|vas|file|rends|rend|viens|dirige|marche|bouge|rejoins|coord|coordonnées)\b/i;
const COME_TO_PLAYER_REGEX = /\b(viens\s+(ici|me\s+voir|vers\s+moi|à\s+moi|la|là)|rejoins[- ]moi|come\s+here)\b/i;
const ADMIN_BROADCAST_REGEX = /^(Set own game mode|Changed the game mode|Teleported |Gave |Gamerule |Stopping the server|Killed |Cleared |Summoned |Set the time|Set the weather)/i;

let chatHistory = [];
let isReplying = false;
let lastReplyAt = -Infinity;

/**
 * Append one speaker turn to the bounded conversational history
 * @param {string} speaker Speaker name or bot username
 * @param {string} text Spoken line
 */
function recordChatTurn(speaker, text) {
  chatHistory.push({ speaker, text });
  if (chatHistory.length > CHAT_HISTORY_LIMIT) {
    chatHistory.shift();
  }
}

/**
 * Summarize the bot's top carried items into a compact comma-separated string
 * @param {object} bot Mineflayer bot instance
 * @returns {string} Compact inventory summary
 */
function summarizeInventory(bot) {
  const counts = new Map();
  const rawItems = typeof bot?.inventory?.items === 'function'
    ? bot.inventory.items()
    : (bot?.inventory?.slots || []).filter(Boolean);

  for (const item of rawItems) {
    if (!item?.name) continue;
    counts.set(item.name, (counts.get(item.name) || 0) + (item.count || 1));
  }
  if (counts.size === 0) return 'vide';

  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([name, count]) => `${count}x ${name}`)
    .join(', ');
}

/**
 * Check whether an incoming chat event represents a server admin/command broadcast rather than player speech
 * @param {string} username Sender name supplied by Mineflayer
 * @param {string} message Raw message string
 * @param {string} [translate] Minecraft translation key
 * @param {object} [jsonMsg] Original ChatMessage object
 * @returns {boolean} True when the message is a server/admin notification
 */
function isSystemBroadcast(username, message, translate = '', jsonMsg = null) {
  if (typeof translate === 'string' && translate.startsWith('chat.type.admin')) {
    return true;
  }
  const rendered = jsonMsg && typeof jsonMsg.toString === 'function' ? jsonMsg.toString().trim() : '';
  if (rendered.startsWith('[')) {
    return true;
  }
  const text = String(message || '').trim();
  if (text.startsWith('[') || ADMIN_BROADCAST_REGEX.test(text)) {
    return true;
  }
  return false;
}

/**
 * Deterministically extract a concrete navigation order from natural-language player chat
 * @param {string} message Player chat message
 * @param {string} username Sender username
 * @returns {{ type: 'goto_coords', x: number, y: number|null, z: number, ignoreY: boolean }|{ type: 'come_to_player', username: string }|null} Extracted intent or null
 */
function extractDirectPlayerIntent(message, username) {
  const text = String(message || '').trim();
  if (!text) return null;

  // Match labeled coordinates in any order (e.g. "x=71 z=90 y=66" or "x: 71, z: 90")
  const labeled = {};
  for (const match of text.matchAll(/\b([xyz])\s*[:=]\s*(-?\d+(?:\.\d+)?)/gi)) {
    labeled[match[1].toLowerCase()] = Number(match[2]);
  }
  if (Number.isFinite(labeled.x) && Number.isFinite(labeled.z)) {
    const hasY = Number.isFinite(labeled.y);
    return {
      type: 'goto_coords',
      x: Math.round(labeled.x),
      y: hasY ? Math.round(labeled.y) : null,
      z: Math.round(labeled.z),
      ignoreY: !hasY
    };
  }

  const numberMatches = Array.from(text.matchAll(/(?<![a-zA-Z0-9_.])(-?\d+(?:\.\d+)?)(?![a-zA-Z0-9_.])/g))
    .map(m => Number(m[1]))
    .filter(Number.isFinite);

  if (numberMatches.length >= 3 && MOVEMENT_OR_PLACE_HINT.test(text)) {
    return {
      type: 'goto_coords',
      x: Math.round(numberMatches[0]),
      y: Math.round(numberMatches[1]),
      z: Math.round(numberMatches[2]),
      ignoreY: false
    };
  }

  if (numberMatches.length === 2 && STRICT_MOVEMENT_HINT.test(text)) {
    return {
      type: 'goto_coords',
      x: Math.round(numberMatches[0]),
      y: null,
      z: Math.round(numberMatches[1]),
      ignoreY: true
    };
  }

  if (COME_TO_PLAYER_REGEX.test(text)) {
    return {
      type: 'come_to_player',
      username
    };
  }

  return null;
}

/**
 * Sanitize an Ollama chat response so it fits Minecraft chat and cannot execute slash commands
 * @param {string|null|undefined} raw Raw model output
 * @returns {string} Clean single-line chat reply, or empty string when unusable
 */
function sanitizeChatReply(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/\s+/g, ' ')
    .replace(/^["'«\s]+|["'»\s]+$/g, '')
    .replace(/[*_`]+/g, '')
    .replace(/^\/+/, '')
    .trim();
  if (!cleaned) return '';
  return cleaned.slice(0, CHAT_REPLY_MAX_LENGTH).trim();
}

/**
 * Safely compute objective progress ratio for conversational grounding
 * @param {object} bot Mineflayer bot instance
 * @param {object} state Global bot state
 * @returns {string} Objective label with exact count/requirement
 */
function formatObjectiveStatus(bot, state) {
  const objective = state?.currentObjective || 'inconnu';
  if (!state?.currentObjective) return objective;
  try {
    const have = countItem(bot, objective);
    const required = getQuestRequirement(bot, state, objective);
    const mode = state?.manualObjective ? 'manuel' : 'auto';
    return `${objective} (${have}/${required}, ${mode})`;
  } catch {
    return objective;
  }
}

/**
 * Build a concise conversational prompt grounded in live bot progression and environment state
 * @param {object} bot Mineflayer bot instance
 * @param {object} state Global bot state
 * @param {string} username Sender username
 * @param {string} message Player chat message
 * @param {Array<{ speaker: string, text: string }>} [history=[]] Recent conversation turns
 * @returns {string} Prompt text ready for Ollama
 */
function buildChatPrompt(bot, state, username, message, history = []) {
  const health = Number.isFinite(bot?.health) ? Math.round(bot.health) : 0;
  const food = Number.isFinite(bot?.food) ? Math.round(bot.food) : 0;
  const pos = bot?.entity?.position;
  const coords = pos ? `${Math.round(pos.x)} ${Math.round(pos.y)} ${Math.round(pos.z)}` : 'inconnues';
  const dimension = getDimension(bot);
  const mode = state?.isSurviving ? 'actif' : 'en pause';
  const objectiveLine = formatObjectiveStatus(bot, state);
  const lastAction = state?.lastActionResult
    ? `${state.lastActionResult.action} (${state.lastActionResult.target || 'none'})`
    : 'aucune';
  const directive = String(state?.managerDirective || '').replace(/\s+/g, ' ').slice(0, 140);
  const inventoryText = summarizeInventory(bot);
  const dest = state?.playerDestination;
  const destText = dest
    ? `${dest.x} ${dest.ignoreY ? '' : `${dest.y} `}${dest.z}`.replace(/\s+/g, ' ')
    : 'aucune';

  const historyBlock = history.length > 0
    ? history.map(entry => `- ${entry.speaker}: ${entry.text}`).join('\n')
    : '- (aucun échange récent)';

  return [
    `Tu es ${bot?.username || 'Ollama'}, un bot joueur Minecraft autonome en mode Survie.`,
    `Réponds en JSON avec les champs "reply" et "intent" (en français, 1 à 2 phrases courtes, moins de 180 caractères, sans markdown, jamais de '/').`,
    `Règles strictes :`,
    `- N'invente AUCUNE action ni capacité (tu ne peux pas te mettre en créatif ni te téléporter).`,
    `- Cite uniquement les valeurs exactes de [État actuel] si on te pose une question sur ton objectif, ta vie, ta position ou ton inventaire.`,
    `- Utilise "intent": "goto_coords" (avec x, y, z) si le joueur demande d'aller à des coordonnées, "come_to_player" s'il demande de venir vers lui, "set_objective" (avec objective, qty) s'il fixe un nouvel objectif, "auto_objective" pour revenir en progression auto, "stop"/"start" pour pause/reprise, sinon "chat".`,
    `- N'annonce que tu vas quelque part ou changes d'objectif QUE si l'intent correspondant est renvoyé.`,
    '',
    `[État actuel]`,
    `- Mode : ${mode}`,
    `- Objectif : ${objectiveLine}`,
    `- Destination joueur : ${destText}`,
    `- Directive : ${directive || 'aucune'}`,
    `- Santé : ${health}/20 | Faim : ${food}/20`,
    `- Position : ${coords} (${dimension})`,
    `- Dernière action : ${lastAction}`,
    `- Inventaire (top 8) : ${inventoryText}`,
    '',
    `[Historique récent]`,
    historyBlock,
    '',
    `[Message du joueur]`,
    `${username}: ${message}`
  ].join('\n');
}

/**
 * Normalize raw output returned by askOllamaChatFn (object or string)
 * @param {object|string|null} rawResult Model output
 * @returns {{ reply: string, intent: string, x?: number, y?: number, z?: number, objective?: string, qty?: number }} Normalized payload
 */
function normalizeChatResponse(rawResult) {
  if (!rawResult) return { reply: '', intent: 'chat' };
  if (typeof rawResult === 'string') return { reply: rawResult, intent: 'chat' };
  return {
    reply: typeof rawResult.reply === 'string' ? rawResult.reply : '',
    intent: typeof rawResult.intent === 'string' ? rawResult.intent : 'chat',
    x: rawResult.x,
    y: rawResult.y,
    z: rawResult.z,
    objective: rawResult.objective,
    qty: rawResult.qty
  };
}

/**
 * Execute the resolved chat intent via host callbacks and return an honest fallback or override message
 * @param {object|null} intent Action intent to perform
 * @param {string} username Sender username
 * @param {object} deps Action callbacks
 * @returns {Promise<{ fallbackReply: string|null, forceMessage: string|null }>} Execution outcome
 */
async function executeResolvedIntent(intent, username, deps) {
  if (!intent || intent.type === 'chat') {
    return { fallbackReply: null, forceMessage: null };
  }

  if (intent.type === 'goto_coords' && typeof deps.onGotoCoords === 'function' && Number.isFinite(intent.x) && Number.isFinite(intent.z)) {
    const res = await deps.onGotoCoords({
      x: Math.round(intent.x),
      y: intent.y !== null && intent.y !== undefined && Number.isFinite(intent.y) ? Math.round(intent.y) : null,
      z: Math.round(intent.z),
      ignoreY: Boolean(intent.ignoreY) || intent.y === null || intent.y === undefined || !Number.isFinite(intent.y),
      requestedBy: username
    });
    if (res && res.ok === false) {
      return { fallbackReply: null, forceMessage: res.message || "Impossible d'aller à ces coordonnées." };
    }
    const coordStr = `${Math.round(intent.x)} ${intent.ignoreY ? '' : `${Math.round(intent.y)} `}${Math.round(intent.z)}`.replace(/\s+/g, ' ');
    const pauseNote = res?.paused ? " (en pause, tape !start)" : '';
    return { fallbackReply: `C'est parti, je vais en ${coordStr}${pauseNote} !`, forceMessage: null };
  }

  if (intent.type === 'come_to_player' && typeof deps.onComeToPlayer === 'function') {
    const res = await deps.onComeToPlayer(username);
    if (res && res.ok === false) {
      return { fallbackReply: null, forceMessage: res.message || `Je ne te vois pas assez près pour te rejoindre, ${username}.` };
    }
    const pauseNote = res?.paused ? " (en pause, tape !start)" : '';
    return { fallbackReply: `J'arrive vers toi, ${username}${pauseNote} !`, forceMessage: null };
  }

  if (intent.type === 'set_objective' && typeof deps.onSetGoal === 'function' && intent.objective) {
    const res = await deps.onSetGoal(intent.objective, intent.qty || 1);
    if (res && res.ok === false) {
      return { fallbackReply: null, forceMessage: res.message || `Objectif '${intent.objective}' inconnu.` };
    }
    return { fallbackReply: res?.message || `Nouvel objectif : ${intent.objective}.`, forceMessage: null };
  }

  if (intent.type === 'auto_objective' && typeof deps.onAutoGoal === 'function') {
    const res = await deps.onAutoGoal();
    return { fallbackReply: res?.message || 'Progression automatique réactivée.', forceMessage: null };
  }

  if (intent.type === 'stop' && typeof deps.onStop === 'function') {
    await deps.onStop();
    return { fallbackReply: 'Mode autonome mis en pause.', forceMessage: null };
  }

  if (intent.type === 'start' && typeof deps.onStart === 'function') {
    await deps.onStart();
    return { fallbackReply: 'Mode autonome relancé !', forceMessage: null };
  }

  return { fallbackReply: null, forceMessage: null };
}

/**
 * Pick the final action intent, giving deterministic regex parsing priority over model intent
 * @param {object|null} directIntent Deterministic parsed intent
 * @param {object} parsedResponse Normalized LLM response
 * @param {string} username Sender username
 * @returns {object|null} Final action intent or null
 */
function selectFinalIntent(directIntent, parsedResponse, username) {
  if (directIntent) return directIntent;
  if (!parsedResponse || parsedResponse.intent === 'chat') return null;
  if (parsedResponse.intent === 'goto_coords') {
    return {
      type: 'goto_coords',
      x: parsedResponse.x,
      y: parsedResponse.y,
      z: parsedResponse.z,
      ignoreY: !Number.isFinite(parsedResponse.y)
    };
  }
  if (parsedResponse.intent === 'come_to_player') {
    return { type: 'come_to_player', username };
  }
  return {
    type: parsedResponse.intent,
    objective: parsedResponse.objective,
    qty: parsedResponse.qty
  };
}

/**
 * Generate a conversational reply and execute any validated player order from natural chat
 * @param {object} bot Mineflayer bot instance
 * @param {object} state Global bot state
 * @param {string} username Sender username
 * @param {string} message Player chat message
 * @param {object} [deps={}] Optional overrides and action callbacks
 * @param {Function} [deps.askOllamaChatFn] Custom chat query function
 * @param {Function} [deps.say] Custom chat output function
 * @param {Function} [deps.onGotoCoords] Callback setting a coordinate destination
 * @param {Function} [deps.onComeToPlayer] Callback walking to a nearby player
 * @param {Function} [deps.onSetGoal] Callback setting a manual objective
 * @param {Function} [deps.onAutoGoal] Callback restoring automatic progression
 * @param {Function} [deps.onStop] Callback pausing autonomous survival
 * @param {Function} [deps.onStart] Callback starting autonomous survival
 * @param {Function} [deps.now] Clock override returning epoch milliseconds
 * @param {number} [deps.minIntervalMs] Cooldown duration between conversational replies
 * @param {boolean} [deps.bypassCooldown=false] Ignore cooldown checks in controlled tests
 * @returns {Promise<string|null>} Sent reply text, or null if skipped or unavailable
 */
async function handlePlayerChat(bot, state, username, message, deps = {}) {
  const cleanMessage = String(message || '').trim();
  if (!cleanMessage) return null;

  const nowFn = deps.now || Date.now;
  const minIntervalMs = deps.minIntervalMs ?? DEFAULT_CHAT_COOLDOWN_MS;
  const now = nowFn();

  if (isReplying) return null;
  if (!deps.bypassCooldown && now - lastReplyAt < minIntervalMs) return null;

  const askFn = deps.askOllamaChatFn || askOllamaChat;
  const sayFn = deps.say || (text => bot.chat(text));
  const botName = bot?.username || 'Ollama';

  isReplying = true;
  lastReplyAt = now;

  try {
    const directIntent = extractDirectPlayerIntent(cleanMessage, username);
    const prompt = buildChatPrompt(bot, state, username, cleanMessage, chatHistory);
    recordChatTurn(username, cleanMessage);

    const rawModelResult = await askFn(prompt);
    const parsed = normalizeChatResponse(rawModelResult);
    const finalIntent = selectFinalIntent(directIntent, parsed, username);
    const outcome = await executeResolvedIntent(finalIntent, username, deps);

    const reply = sanitizeChatReply(outcome.forceMessage || parsed.reply || outcome.fallbackReply);
    if (!reply) return null;

    recordChatTurn(botName, reply);
    sayFn(reply);
    return reply;
  } catch (error) {
    console.warn('[CHAT] Failed to answer player chat:', error.message);
    return null;
  } finally {
    isReplying = false;
  }
}

/**
 * Reset conversational chat history, lock state, and cooldown timer for tests
 */
function resetChatHistory() {
  chatHistory = [];
  isReplying = false;
  lastReplyAt = -Infinity;
}

module.exports = {
  handlePlayerChat,
  buildChatPrompt,
  sanitizeChatReply,
  extractDirectPlayerIntent,
  isSystemBroadcast,
  resetChatHistory
};
