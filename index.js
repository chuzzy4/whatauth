import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  Browsers
} from '@whiskeysockets/baileys';

import qrcode from 'qrcode-terminal';
import pino from 'pino';

import {
  readFile,
  writeFile,
  rename
} from 'node:fs/promises';

const LOVE_EMOJI = '❤️';

const AUTH_FOLDER = './baileys_auth';
const SEEN_FILE = './seen-numbers.json';
const CONTACTS_FILE = './saved-contacts.json';

let sock = null;

let savedContacts = new Set();
let seenSenders = new Set();

let lidToPn = new Map();
let pnToLid = new Map();

let contactsSyncComplete = false;
let syncFallbackTimer = null;

const pendingMessages = new Map();
const messagesInProgress = new Set();

let saveQueue = Promise.resolve();
let reconnectTimer = null;
let reconnectAttempts = 0;
let nextSaveId = 0;

// -----------------------------------------
// NORMALIZE WHATSAPP IDENTIFIERS
// -----------------------------------------

function normalizeJid(value) {
  if (!value || typeof value !== 'string') return '';

  const id = value.trim();
  if (!id) return '';

  if (!id.includes('@')) {
    const digits = id.replace(/\D/g, '');
    return digits.length >= 7 ? `${digits}@s.whatsapp.net` : '';
  }

  const separator = id.lastIndexOf('@');
  const user = id.slice(0, separator).split(':')[0];
  const server = id.slice(separator + 1);

  return `${user}@${server}`;
}

// -----------------------------------------
// LID AND PHONE NUMBER MAPPING
// -----------------------------------------

function addLidMapping(mapping) {
  const lid = normalizeJid(mapping?.lid);
  const pn = normalizeJid(mapping?.pn);

  if (!lid.endsWith('@lid') || !pn.endsWith('@s.whatsapp.net')) {
    return;
  }

  lidToPn.set(lid, pn);
  pnToLid.set(pn, lid);

  // Retroactively link saved/seen status across newly discovered aliases
  if (savedContacts.has(lid) || savedContacts.has(pn)) {
    savedContacts.add(lid);
    savedContacts.add(pn);
  }
  if (seenSenders.has(lid) || seenSenders.has(pn)) {
    seenSenders.add(lid);
    seenSenders.add(pn);
  }
}

function getAliases(values) {
  const aliases = new Set();

  for (const value of values) {
    const id = normalizeJid(value);
    if (!id) continue;

    aliases.add(id);

    if (lidToPn.has(id)) aliases.add(lidToPn.get(id));
    if (pnToLid.has(id)) aliases.add(pnToLid.get(id));
  }

  return [...aliases];
}

// -----------------------------------------
// SAVE CONTACTS & EXISTING CHATS
// -----------------------------------------

function addSavedContact(contact) {
  if (!contact) return false;

  // Only treat as a saved contact if it actually has a saved name/verifiedName
  // or comes from the contacts list
  const identifiers = [contact.id, contact.lid, contact.phoneNumber];
  if (contact.id?.endsWith('@lid') && contact.phoneNumber) {
    addLidMapping({ lid: contact.id, pn: contact.phoneNumber });
  }

  const aliases = getAliases(identifiers);
  let added = false;

  for (const id of aliases) {
    if (!savedContacts.has(id)) {
      savedContacts.add(id);
      added = true;
    }
  }

  return added;
}

function markChatAsExisting(jid) {
  const normalized = normalizeJid(jid);
  if (
    !normalized ||
    normalized === 'status@broadcast' ||
    normalized.endsWith('@g.us') ||
    normalized.endsWith('@broadcast') ||
    normalized.endsWith('@newsletter')
  ) {
    return false;
  }

  const aliases = getAliases([normalized]);
  let added = false;

  for (const id of aliases) {
    if (!seenSenders.has(id)) {
      seenSenders.add(id);
      added = true;
    }
  }

  return added;
}

// -----------------------------------------
// LOAD & PERSIST DATA
// -----------------------------------------

async function loadData() {
  try {
    const data = JSON.parse(await readFile(SEEN_FILE, 'utf8'));
    if (Array.isArray(data)) seenSenders = new Set(data);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  try {
    const data = JSON.parse(await readFile(CONTACTS_FILE, 'utf8'));
    if (Array.isArray(data.contacts)) savedContacts = new Set(data.contacts);
    if (Array.isArray(data.lidMappings)) {
      for (const mapping of data.lidMappings) addLidMapping(mapping);
    }
    contactsSyncComplete = data.syncComplete === true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  console.log('\n========== BOT DATA ==========');
  console.log('Existing/welcomed chats:', seenSenders.size);
  console.log('Saved contacts loaded:', savedContacts.size);
  console.log('Contact sync complete:', contactsSyncComplete);
  console.log('==============================\n');
}

function persistState() {
  const seenSnapshot = [...seenSenders];
  const contactsSnapshot = {
    syncComplete: contactsSyncComplete,
    contacts: [...savedContacts],
    lidMappings: [...lidToPn.entries()].map(([lid, pn]) => ({ lid, pn }))
  };

  saveQueue = saveQueue.catch(() => {}).then(async () => {
    const id = ++nextSaveId;
    const seenTemp = `${SEEN_FILE}.${process.pid}.${id}.tmp`;
    const contactsTemp = `${CONTACTS_FILE}.${process.pid}.${id}.tmp`;

    await writeFile(seenTemp, JSON.stringify(seenSnapshot, null, 2) + '\n');
    await rename(seenTemp, SEEN_FILE);

    await writeFile(contactsTemp, JSON.stringify(contactsSnapshot, null, 2) + '\n');
    await rename(contactsTemp, CONTACTS_FILE);
  });

  return saveQueue;
}

// -----------------------------------------
// IDENTIFY MESSAGE SENDER
// -----------------------------------------

function getMessageAliases(message) {
  const key = message.key || {};

  const remoteJid = normalizeJid(key.remoteJid);
  const remoteJidAlt = normalizeJid(key.remoteJidAlt);
  const senderPn = normalizeJid(key.senderPn);
  const participant = normalizeJid(key.participant);

  const allIds = [remoteJid, remoteJidAlt, senderPn, participant].filter(Boolean);
  const lid = allIds.find(id => id.endsWith('@lid')) || '';
  const pn = allIds.find(id => id.endsWith('@s.whatsapp.net')) || '';

  if (lid && pn) {
    addLidMapping({ lid, pn });
  }

  return getAliases(allIds);
}

// -----------------------------------------
// HANDLE INCOMING MESSAGE
// -----------------------------------------

async function handleIncomingMessage(message) {
  if (!message.message) return;

  const chatId = message.key?.remoteJid;
  if (!chatId) return;

  // Ignore groups, statuses and channels.
  if (
    chatId === 'status@broadcast' ||
    chatId.endsWith('@g.us') ||
    chatId.endsWith('@broadcast') ||
    chatId.endsWith('@newsletter')
  ) {
    return;
  }

  const aliases = getMessageAliases(message);
  if (aliases.length === 0) return;

  // If YOU sent a message to this chat, mark it as existing and do not auto-reply.
  if (message.key?.fromMe) {
    if (markChatAsExisting(chatId)) {
      await persistState();
    }
    return;
  }

  // Queue message until initial sync completes.
  if (!contactsSyncComplete) {
    if (pendingMessages.size < 500) {
      pendingMessages.set(aliases[0], message);
    }
    console.log('Message queued: initial sync in progress.');
    return;
  }

  // 1. Never message saved contacts.
  if (aliases.some(id => savedContacts.has(id))) {
    console.log('Skipped saved contact:', aliases[0]);
    return;
  }

  // 2. Never message existing chats or already welcomed numbers.
  if (aliases.some(id => seenSenders.has(id))) {
    console.log('Skipped existing chat / already welcomed:', aliases[0]);
    return;
  }

  // Prevent simultaneous duplicate messages.
  if (aliases.some(id => messagesInProgress.has(id))) return;

  for (const id of aliases) {
    messagesInProgress.add(id);
    seenSenders.add(id);
  }

  try {
    await persistState();

    await sock.sendMessage(chatId, { text: LOVE_EMOJI });
    console.log('❤️ Welcome message sent to new chat:', aliases[0]);
  } catch (error) {
    for (const id of aliases) {
      seenSenders.delete(id);
    }
    await persistState();
    console.error('Welcome message failed:', error.message);
  } finally {
    for (const id of aliases) {
      messagesInProgress.delete(id);
    }
  }
}

async function processPendingMessages() {
  if (!contactsSyncComplete) return;

  const messages = [...pendingMessages.values()];
  pendingMessages.clear();

  if (messages.length > 0) {
    console.log(`Processing ${messages.length} queued messages...`);
  }

  for (const message of messages) {
    await handleIncomingMessage(message);
  }
}

function finalizeSync() {
  if (contactsSyncComplete) return;

  contactsSyncComplete = true;
  if (syncFallbackTimer) {
    clearTimeout(syncFallbackTimer);
    syncFallbackTimer = null;
  }

  console.log('\nINITIAL SYNCHRONIZATION COMPLETE!');
  console.log(`Protected contacts: ${savedContacts.size}`);
  console.log(`Existing chats ignored: ${seenSenders.size}`);
  console.log('Welcome bot is now ACTIVE.\n');

  persistState().then(() => processPendingMessages());
}

// -----------------------------------------
// CONNECT TO WHATSAPP
// -----------------------------------------

async function connectToWhatsApp(state, saveCreds) {
  const currentSock = makeWASocket({
    auth: state,
    logger: pino({ level: 'warn' }), // Reduces terminal noise
    printQRInTerminal: false,
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: true,
    markOnlineOnConnect: false
  });

  sock = currentSock;

  currentSock.ev.on('creds.update', saveCreds);

  // ---------------------------------------
  // HISTORY, CHATS & CONTACT SYNCHRONIZATION
  // ---------------------------------------

  currentSock.ev.on(
    'messaging-history.set',
    async ({
      chats = [],
      contacts = [],
      messages = [],
      lidPnMappings = [],
      isLatest
    }) => {
      if (sock !== currentSock) return;

      for (const mapping of lidPnMappings) {
        addLidMapping(mapping);
      }

      for (const contact of contacts) {
        addSavedContact(contact);
      }

      // Mark all historical chats as existing so they never get welcomed
      for (const chat of chats) {
        markChatAsExisting(chat.id);
      }

      for (const msg of messages) {
        if (msg.key?.remoteJid) {
          getMessageAliases(msg); // Extracts LID <-> PN mappings from history
          markChatAsExisting(msg.key.remoteJid);
        }
      }

      console.log(
        `Sync batch processed | Contacts: ${savedContacts.size} | Existing Chats: ${seenSenders.size}`
      );

      if (isLatest === true) {
        finalizeSync();
      } else {
        await persistState();
      }
    }
  );

  currentSock.ev.on('chats.upsert', async (chats) => {
    if (sock !== currentSock) return;
    let changed = false;
    for (const chat of chats) {
      if (markChatAsExisting(chat.id)) changed = true;
    }
    if (changed) await persistState();
  });

  currentSock.ev.on('contacts.upsert', async (contacts) => {
    if (sock !== currentSock) return;
    let added = 0;
    for (const contact of contacts) {
      if (addSavedContact(contact)) added++;
    }
    if (added > 0) await persistState();
  });

  currentSock.ev.on('contacts.update', async (contacts) => {
    if (sock !== currentSock) return;
    let added = 0;
    for (const contact of contacts) {
      if (addSavedContact(contact)) added++;
    }
    if (added > 0) await persistState();
  });

  // ---------------------------------------
  // CONNECTION MANAGEMENT
  // ---------------------------------------

  currentSock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (sock !== currentSock) return;

    if (qr) {
      console.log('\nScan this QR code using WhatsApp > Linked devices:\n');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      reconnectAttempts = 0;
      console.log('\nWHATSAPP CONNECTED SUCCESSFULLY!');

      if (!contactsSyncComplete) {
        console.log('Waiting for history & contact sync (15s fallback)...');
        syncFallbackTimer = setTimeout(() => {
          if (!contactsSyncComplete) {
            console.log('Sync timeout reached. Activating bot with current data.');
            finalizeSync();
          }
        }, 15000);
      } else {
        console.log('Welcome bot: ACTIVE');
      }
    }

    if (connection !== 'close') return;

    if (syncFallbackTimer) {
      clearTimeout(syncFallbackTimer);
      syncFallbackTimer = null;
    }

    const statusCode = lastDisconnect?.error?.output?.statusCode;
    console.error('WhatsApp connection closed. Status:', statusCode);

    if (
      statusCode === DisconnectReason.loggedOut ||
      statusCode === DisconnectReason.connectionReplaced ||
      statusCode === DisconnectReason.forbidden ||
      statusCode === DisconnectReason.multideviceMismatch
    ) {
      console.error('Permanent disconnect. Re-link required.');
      return;
    }

    if (reconnectTimer) return;
    reconnectAttempts++;

    const delay =
      statusCode === DisconnectReason.restartRequired
        ? 1000
        : Math.min(30000, 2000 * 2 ** Math.min(reconnectAttempts - 1, 4));

    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null;
      await connectToWhatsApp(state, saveCreds).catch(console.error);
    }, delay);
  });

  // ---------------------------------------
  // INCOMING & OUTGOING MESSAGES
  // ---------------------------------------

  currentSock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (sock !== currentSock) return;

    // 'append' catches messages sent from your phone; 'notify' catches new incoming messages
    if (type !== 'notify' && type !== 'append') return;

    for (const message of messages) {
      await handleIncomingMessage(message);
    }
  });
}

async function main() {
  await loadData();
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_FOLDER);
  await connectToWhatsApp(state, saveCreds);
}

main().catch((error) => {
  console.error('Application failed:', error);
  process.exitCode = 1;
});