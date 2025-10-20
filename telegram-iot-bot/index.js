import TelegramBot from 'node-telegram-bot-api';
import mqtt from 'mqtt';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
dotenv.config();

// --- Konfigurasi dari .env ---
const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
const MQTT_HOST = process.env.MQTT_HOST || 'localhost';
const MQTT_PORT = parseInt(process.env.MQTT_PORT || '1883');
const MQTT_CLIENT_ID = process.env.MQTT_CLIENT_ID || 'telegram_iot_bot_' + Math.random().toString(16).slice(2, 10);

// Topics aligned with ESP32 firmware
const PRESENCE_TOPIC = 'smarthome/controller/presence';
const PING_TOPIC = 'smarthome/device/ping';
const PING_ECHO_TOPIC = 'smarthome/device/ping/echo';

// --- Data Device ---
const devices = JSON.parse(fs.readFileSync('./devices.json', 'utf-8'));

// --- State: presence/status per device ---
// populated from MQTT 'smarthome/<id>/status'
const deviceStatus = {}; // { '<id>': 'ON'|'OFF'|'offline' }

// controller presence (from PRESENCE_TOPIC)
let controllerPresence = 'offline';

// track active chats to notify about realtime controller presence changes
const activeChats = new Set();

// Initialize as unknown/offline until we hear otherwise
for (const d of devices) deviceStatus[d.id] = 'offline';

// --- Inisialisasi ---
if (!TELEGRAM_TOKEN) {
  console.error('TELEGRAM_TOKEN tidak ditemukan di .env. Proses dihentikan.');
  process.exit(1);
}

const bot = new TelegramBot(TELEGRAM_TOKEN, { polling: true });
const mqttClient = mqtt.connect({
  host: MQTT_HOST,
  port: MQTT_PORT,
  clientId: MQTT_CLIENT_ID,
});

// --- MQTT Events ---
mqttClient.on('connect', () => {
  console.log('[MQTT] Connected to broker');
  // Subscribe to status topics and ping
  mqttClient.subscribe('smarthome/+/status');
  mqttClient.subscribe(PING_TOPIC);
  // Subscribe to controller presence so we get retained presence state
  mqttClient.subscribe(PRESENCE_TOPIC);
});

mqttClient.on('message', (topic, message) => {
  const payload = message.toString();
  console.log(`[MQTT RX] ${topic} = ${payload}`);

  if (topic === PING_TOPIC) {
    // Echo back to ping echo topic exactly as firmware expects
    mqttClient.publish(PING_ECHO_TOPIC, payload, { retain: false });
    return;
  }

  // Track controller presence topic
  if (topic === PRESENCE_TOPIC) {
    const newPresence = (payload || '').toString().trim().toLowerCase() || 'offline';
    if (newPresence !== controllerPresence) {
      const prev = controllerPresence;
      controllerPresence = newPresence;
      console.log(`[PRESENCE] controller changed: ${prev} -> ${controllerPresence}`);

      const text = controllerPresence === 'online'
        ? '✅ Controller kini ONLINE. Perintah dapat dikirim ke perangkat.'
        : '⚠️ Controller OFFLINE. Semua perintah akan diblokir sampai controller kembali online.';

      for (const chatId of activeChats) {
        bot.sendMessage(chatId, text).catch(() => {});
      }
    }
    return;
  }

  // Track device status topics: smarthome/<id>/status
  const statusMatch = topic.match(/^smarthome\/(.+?)\/status$/);
  if (statusMatch) {
    const id = statusMatch[1];
    const s = (payload || '').toString().trim();
    deviceStatus[id] = s ? s.toUpperCase() : 'OFF';
    console.log(`[STATUS] ${id} = ${deviceStatus[id]}`);
  }
});

// --- Telegram Command ---
bot.onText(/\/start/, (msg) => {
  const chatId = msg.chat.id;
  bot.sendMessage(
    chatId,
    'Selamat datang di *SmartHome Controller Bot* 🏠\nGunakan /device untuk lihat daftar perangkat.',
    { parse_mode: 'Markdown' }
  );
});

bot.onText(/\/device/, (msg) => {
  const chatId = msg.chat.id;
  activeChats.add(chatId);
  // Build a keyboard listing devices (user must pick one to see ON/OFF)
  const keyboard = devices.map((d) => [{ text: d.name, callback_data: `device:${d.id}` }]);
  keyboard.push([{ text: '📡 Monitoring', callback_data: 'monitor' }]);

  bot.sendMessage(chatId, 'Pilih perangkat:', { reply_markup: { inline_keyboard: keyboard } });
});

// --- Tombol Callback ---
bot.on('callback_query', (query) => {
  const chatId = query.message.chat.id;
  const data = query.data;

  // data format: "device:<id>" or "action:<id>_ON" / "action:<id>_OFF" / "back"
  if (data.startsWith('device:')) {
    const deviceId = data.split(':')[1];
    const device = devices.find((d) => d.id === deviceId);
    if (!device) return bot.answerCallbackQuery(query.id, { text: 'Device tidak ditemukan' });

    // send photo and show ON/OFF buttons
    const imagePath = path.resolve(device.image);
    const photoStream = fs.existsSync(imagePath) ? fs.createReadStream(imagePath) : null;
    const status = deviceStatus[deviceId] || 'offline';

    const caption = `*${device.name}*\nID: ${device.id}\nStatus: ${status}`;

    const opts = {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✅ ON', callback_data: `action:${deviceId}_ON` },
            { text: '❌ OFF', callback_data: `action:${deviceId}_OFF` },
          ],
          [{ text: '🔙 Kembali ke daftar perangkat', callback_data: 'back' }],
        ],
      },
    };

    if (photoStream) bot.sendPhoto(chatId, photoStream, { ...opts, caption });
    else bot.sendMessage(chatId, caption, opts);

    return bot.answerCallbackQuery(query.id);
  }

  if (data === 'back') {
    // re-show device list
    const keyboard = devices.map((d) => [{ text: d.name, callback_data: `device:${d.id}` }]);
    bot.sendMessage(chatId, 'Pilih perangkat:', { reply_markup: { inline_keyboard: keyboard } });
    return bot.answerCallbackQuery(query.id);
  }

  if (data === 'monitor') {
    // Show controller presence and presence/status of all devices with option to refresh or go back
    const lines = [ `*Controller presence:* ${controllerPresence}` ].concat(
      devices.map((d) => `*${d.name}* (ID: ${d.id}) — ${deviceStatus[d.id] || 'offline'}`)
    );
    const monitorKeyboard = [
      [{ text: '🔄 Refresh', callback_data: 'monitor_refresh' }],
      [{ text: '🔙 Kembali ke daftar perangkat', callback_data: 'back' }],
    ];

    bot.sendMessage(chatId, `Monitoring perangkat:\n\n${lines.join('\n')}`, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: monitorKeyboard } });
    return bot.answerCallbackQuery(query.id);
  }

  if (data === 'monitor_refresh') {
    const lines = [ `*Controller presence:* ${controllerPresence}` ].concat(
      devices.map((d) => `*${d.name}* (ID: ${d.id}) — ${deviceStatus[d.id] || 'offline'}`)
    );
    const monitorKeyboard = [
      [{ text: '🔄 Refresh', callback_data: 'monitor_refresh' }],
      [{ text: '🔙 Kembali ke daftar perangkat', callback_data: 'back' }],
    ];

    bot.sendMessage(chatId, `Monitoring perangkat (refresh):\n\n${lines.join('\n')}`, { parse_mode: 'Markdown', reply_markup: { inline_keyboard: monitorKeyboard } });
    return bot.answerCallbackQuery(query.id);
  }

  if (data.startsWith('action:')) {
    const [devicePart, command] = data.split(':')[1].split('_');
    const deviceId = devicePart;

    // presence check: if controller or device is offline, warn and do not send command
    const presence = deviceStatus[deviceId] || 'offline';
    if (controllerPresence !== 'online') {
      bot.answerCallbackQuery(query.id, { text: `Gagal: controller sedang offline`, show_alert: true });
      return bot.sendMessage(chatId, `⚠️ Controller sedang offline. Tidak dapat mengirim perintah ke perangkat.`);
    }
    if (presence === 'offline') {
      bot.answerCallbackQuery(query.id, { text: `Gagal: perangkat ${deviceId} sedang offline`, show_alert: true });
      return bot.sendMessage(chatId, `⚠️ Perangkat ${deviceId} sedang offline. Tidak dapat mengirim perintah.`);
    }

    const topic = `smarthome/${deviceId}/perintah`;
    mqttClient.publish(topic, command);

    bot.answerCallbackQuery(query.id, { text: `Command ${command} dikirim ke ${deviceId}` });
    return bot.sendMessage(chatId, `💡 ${deviceId} -> ${command}`);
  }
});

// --- Greeting handlers ---
const GREETINGS = ['halo', 'shalom', 'p', 'skariga', 'letsgo'];

bot.on('message', (msg) => {
  const text = (msg.text || '').trim().toLowerCase();
  // register as active chat for realtime presence alerts
  if (msg.chat && msg.chat.id) activeChats.add(msg.chat.id);
  if (!text) return;

  // long sentence at start (as requested): if message starts with one of the greetings, reply with a long paragraph then show device menu
  if (GREETINGS.includes(text)) {
    const longGreeting = `Halo! Selamat datang di SmartHome Controller. Saya dapat membantu Anda melihat daftar perangkat, memantau status, dan mengirim perintah ON/OFF ke perangkat Anda. Silakan pilih perangkat yang ingin Anda kontrol dari daftar berikut.`;
    const keyboard = devices.map((d) => [{ text: d.name, callback_data: `device:${d.id}` }]);
    // add monitoring button
    keyboard.push([{ text: '📡 Monitoring', callback_data: 'monitor' }]);

    bot.sendMessage(msg.chat.id, longGreeting).then(() => {
      bot.sendMessage(msg.chat.id, 'Pilih perangkat:', { reply_markup: { inline_keyboard: keyboard } });
    });
  }
});

// --- /status command: show status of all devices ---
bot.onText(/\/status/, (msg) => {
  const chatId = msg.chat.id;
  activeChats.add(chatId);
  const lines = devices.map((d) => `*${d.name}* (ID: ${d.id}) — ${deviceStatus[d.id] || 'offline'}`);
  bot.sendMessage(chatId, `Status perangkat:\n\n${lines.join('\n')}`, { parse_mode: 'Markdown' });
});
