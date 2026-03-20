require('dotenv').config();
const express = require('express');
const TelegramBot = require('node-telegram-bot-api');
const mongoose = require('mongoose');

// ===================================================================
// CONFIG (MOMO INFO)
// ===================================================================
const PORT = process.env.PORT || 10000;
const BOT_TOKEN = process.env.BOT_TOKEN;
const ADMIN_CHAT_ID = String(process.env.ADMIN_CHAT_ID).trim();
const SERVER_URL = process.env.SERVER_URL;
const MONGODB_URI = process.env.MONGODB_URI;
const MOMO_NUMBER = "0546768004"; // <-- Put your MoMo Number here
const MOMO_NAME = "Fati";         // <-- Put your MoMo Name here

mongoose.connect(MONGODB_URI).then(() => console.log('✅ DB Connected'));

const Order = mongoose.model('Order', new mongoose.Schema({
  orderId: String,
  userChatId: Number,
  items: Array, 
  totalPrice: Number,
  name: String,
  phone: String,
  status: { type: String, default: 'pending' }
}, { timestamps: true }));

const Product = mongoose.model('Product', new mongoose.Schema({
  lashType: String,
  price: Number
}));

const userStates = {}; 
const carts = {}; 

const LASH_TYPES = ['🌿 Natural Lashes', '🪶 Wispy Lashes', '💋 Dramatic Lashes', '🎨 Colored Lashes'];
const LASH_STYLES = {
  '🌿 Natural Lashes': ['Flutter Natural', 'Baby Doll', 'Everyday Soft'],
  '🪶 Wispy Lashes': ['Wispy Cat Eye', '5D Mink'],
  '💋 Dramatic Lashes': ['Glam Volume', 'Full Drama'],
  '🎨 Colored Lashes': ['Purple Ombre', 'Blue Tips']
};

const bot = new TelegramBot(BOT_TOKEN);
bot.setWebHook(`${SERVER_URL}/bot${BOT_TOKEN}`);

const app = express();
app.use(express.json());
app.post(`/bot${BOT_TOKEN}`, (req, res) => { bot.processUpdate(req.body); res.sendStatus(200); });

// ===================================================================
// MESSAGE HANDLER
// ===================================================================
bot.on('message', async (msg) => {
  const chatId = msg.chat.id;
  const text = msg.text?.trim();
  const isAdmin = String(chatId) === ADMIN_CHAT_ID;

  if (isAdmin && text?.startsWith('/setprice')) {
    const parts = text.replace('/setprice', '').trim().split(' ');
    const price = parseFloat(parts.pop());
    const lashType = parts.join(' ').trim();
    if (!lashType || isNaN(price)) return bot.sendMessage(chatId, '❌ Use: /setprice Lash Type 50');
    await Product.findOneAndUpdate({ lashType }, { lashType, price }, { upsert: true });
    return bot.sendMessage(chatId, `✅ Price updated: ${lashType} = GHS ${price}`);
  }

  if (text === '🛒 View Bag') {
    if (!carts[chatId]?.length) return bot.sendMessage(chatId, "Your bag is empty! 💕");
    return sendCartOptions(chatId);
  }

  if (text === '/start' || text?.toLowerCase() === 'hi') {
    carts[chatId] = []; 
    userStates[chatId] = { step: 'lashType' };
    return bot.sendMessage(chatId, '✨ *Welcome to Fy Lashes!* 💕\n\nPick a lash type:', {
      parse_mode: 'Markdown',
      reply_markup: { keyboard: [...chunk(LASH_TYPES, 2), [{ text: '🛒 View Bag' }]], resize_keyboard: true }
    });
  }

  const state = userStates[chatId];
  if (!state) return;

  if (state.step === 'lashType' && LASH_TYPES.includes(text)) {
    state.lashType = text; state.step = 'lashStyle';
    return bot.sendMessage(chatId, 'Pick a style:', { reply_markup: { keyboard: [...chunk(LASH_STYLES[text], 2), [{ text: '🛒 View Bag' }]], resize_keyboard: true } });
  }

  if (state.step === 'lashStyle') {
    state.lashStyle = text; state.step = 'qty';
    return bot.sendMessage(chatId, `How many pairs?`, { reply_markup: { keyboard: [[{ text: '🛒 View Bag' }]], resize_keyboard: true } });
  }

  if (state.step === 'qty' || state.step === 'edit_qty_mode') {
    const q = parseInt(text);
    if (!q || q < 1) return bot.sendMessage(chatId, '❗ Enter a valid number:');
    if (state.step === 'edit_qty_mode') {
      carts[chatId][carts[chatId].length - 1].qty = q;
    } else {
      const p = await Product.findOne({ lashType: state.lashType });
      carts[chatId].push({ type: state.lashType, style: state.lashStyle, qty: q, price: p ? p.price : 0 });
    }
    state.step = 'idle'; 
    return sendCartOptions(chatId);
  }

  if (state.step === 'name') { state.name = text; state.step = 'phone'; return bot.sendMessage(chatId, 'Phone number:'); }
  if (state.step === 'phone') { state.phone = text; await finalizeMultiOrder(chatId, state); }
});

// ===================================================================
// CALLBACK HANDLER
// ===================================================================
bot.on('callback_query', async (query) => {
  const chatId = query.message.chat.id;
  const data = query.data;

  if (data === 'add_more') {
    userStates[chatId] = { step: 'lashType' };
    bot.sendMessage(chatId, 'Pick lash type:', { reply_markup: { keyboard: [...chunk(LASH_TYPES, 2), [{ text: '🛒 View Bag' }]], resize_keyboard: true } });
  }
  if (data === 'edit_last_qty') {
    userStates[chatId] = { step: 'edit_qty_mode' };
    bot.sendMessage(chatId, `New quantity for ${carts[chatId].slice(-1)[0].style}:`);
  }
  if (data === 'remove_last') {
    carts[chatId]?.pop();
    carts[chatId]?.length ? sendCartOptions(chatId) : bot.sendMessage(chatId, "Bag is empty.");
  }
  if (data === 'clear_bag') { carts[chatId] = []; delete userStates[chatId]; bot.sendMessage(chatId, "Bag cleared.", { reply_markup: { remove_keyboard: true } }); }
  if (data === 'checkout') { userStates[chatId] = { step: 'name' }; bot.sendMessage(chatId, 'Full Name:', { reply_markup: { remove_keyboard: true } }); }

  // --- ADMIN ACTIONS ---
  if (data.startsWith('admin_confirm_')) {
    const id = data.replace('admin_confirm_', '');
    const order = await Order.findOneAndUpdate({ orderId: id }, { status: 'confirmed' });
    if (order) {
      bot.sendMessage(order.userChatId, `✅ *Update!* Your order \`${id}\` has been received! 💕`, { parse_mode: 'Markdown' });
      bot.editMessageReplyMarkup({ inline_keyboard: [[{ text: '💳 Send Momo Info', callback_data: `admin_momo_${id}` }], [{ text: '❌ Out of Stock', callback_data: `admin_out_${id}` }]] }, { chat_id: ADMIN_CHAT_ID, message_id: query.message.message_id });
    }
  }

  if (data.startsWith('admin_momo_')) {
    const id = data.replace('admin_momo_', '');
    const order = await Order.findOne({ orderId: id });
    if (order) {
      bot.sendMessage(order.userChatId, `💳 *Payment Information*\n━━━━━━━━━━━━━━━━━━\nPlease pay *GHS ${order.totalPrice}* to:\n\n📱 Number: \`${MOMO_NUMBER}\` \n👤 Name: *${MOMO_NAME}*\n━━━━━━━━━━━━━━━━━━\nKindly send a screenshot here once paid! 💕`, { parse_mode: 'Markdown' });
      bot.editMessageText(query.message.text + "\n\n✅ *Status: Confirmed & Payment Info Sent*", { chat_id: ADMIN_CHAT_ID, message_id: query.message.message_id });
    }
  }

  if (data.startsWith('admin_out_')) {
    const id = data.replace('admin_out_', '');
    const order = await Order.findOneAndUpdate({ orderId: id }, { status: 'cancelled' });
    if (order) {
      bot.sendMessage(order.userChatId, `❌ *Notice from Fy Lashes*\n\nOrder \`${id}\` is currently *Out of Stock*. Sorry! 💕`, { parse_mode: 'Markdown' });
      bot.editMessageText(query.message.text + "\n\n❌ *Status: Marked Out of Stock*", { chat_id: ADMIN_CHAT_ID, message_id: query.message.message_id });
    }
  }

  bot.answerCallbackQuery(query.id);
});

// ===================================================================
// HELPERS
// ===================================================================
function sendCartOptions(chatId) {
  const items = carts[chatId] || [];
  let summary = "🛒 *Bag Summary:*\n\n";
  items.forEach((item, i) => { summary += `${i+1}. ${item.type} (${item.style}) x${item.qty}\n`; });
  bot.sendMessage(chatId, summary, {
    parse_mode: 'Markdown',
    reply_markup: {
      inline_keyboard: [
        [{ text: '➕ Add More', callback_data: 'add_more' }, { text: '🛍️ Checkout', callback_data: 'checkout' }],
        [{ text: '✏️ Edit Qty', callback_data: 'edit_last_qty' }, { text: '❌ Remove', callback_data: 'remove_last' }],
        [{ text: '🗑️ Clear Bag', callback_data: 'clear_bag' }]
      ]
    }
  });
}

async function finalizeMultiOrder(chatId, state) {
  const items = carts[chatId];
  const orderId = `FY-${Date.now()}`;
  let total = 0; let summary = '';
  items.forEach(item => { total += (item.price * item.qty); summary += `• ${item.type} (${item.style}) x${item.qty}\n`; });

  await Order.create({ orderId, userChatId: chatId, items, totalPrice: total, name: state.name, phone: state.phone });
  
  bot.sendMessage(ADMIN_CHAT_ID, `🟡 *NEW ORDER*\n🆔 \`${orderId}\` \n👤 ${state.name} \n📞 ${state.phone}\n\n${summary}\n💰 *TOTAL: GHS ${total}*`, { 
    parse_mode: 'Markdown',
    reply_markup: { inline_keyboard: [
        [{ text: '✅ Confirm Order', callback_data: `admin_confirm_${orderId}` }],
        [{ text: '❌ Out of Stock', callback_data: `admin_out_${orderId}` }]
    ]}
  });

  bot.sendMessage(chatId, `✅ Order Sent! Total: GHS ${total}. We will contact you soon! 💕`);
  delete userStates[chatId]; delete carts[chatId];
}

function chunk(arr, size) {
  const r = [];
  for (let i = 0; i < arr.length; i += size) r.push(arr.slice(i, i + size));
  return r;
}

app.listen(PORT, '0.0.0.0', () => console.log(`🌸 Bot running on ${PORT}`));