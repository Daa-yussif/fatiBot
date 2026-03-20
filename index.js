require('dotenv').config();
const express   = require('express');
const TelegramBot = require('node-telegram-bot-api');
const mongoose  = require('mongoose');
const Groq      = require('groq-sdk');

// ===================================================================
// ENV VARIABLES
// ===================================================================
const PORT          = process.env.PORT          || 10000;
const BOT_TOKEN     = process.env.BOT_TOKEN;
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID;
const SERVER_URL    = process.env.SERVER_URL;
const MONGODB_URI   = process.env.MONGODB_URI;
const GROQ_API_KEY  = process.env.GROQ_API_KEY;
const SHOP_LOCATION = process.env.SHOP_LOCATION || 'OBUASI OPPOSITE SARK MOMO SHOP';

if (!BOT_TOKEN || !ADMIN_CHAT_ID || !SERVER_URL || !MONGODB_URI || !GROQ_API_KEY) {
  console.error('❌ Missing required env vars. Check BOT_TOKEN, ADMIN_CHAT_ID, SERVER_URL, MONGODB_URI, GROQ_API_KEY');
  process.exit(1);
}

// ===================================================================
// MONGODB SCHEMAS
// ===================================================================
mongoose.connect(MONGODB_URI)
  .then(() => console.log('✅ MongoDB connected'))
  .catch(err => { console.error('❌ MongoDB error:', err.message); process.exit(1); });

// ── Customer schema ─────────────────────────────────────────────────
const customerSchema = new mongoose.Schema({
  telegramId: { type: Number, required: true, unique: true },
  firstName:  String,
  lastName:   String,
  username:   String,
  phone:      String,
  aiHistory: [{
    role:    { type: String, enum: ['user', 'assistant'] },
    content: String,
    at:      { type: Date, default: Date.now },
  }],
}, { timestamps: true });

const Customer = mongoose.model('Customer', customerSchema);

// ── Order schema ─────────────────────────────────────────────────────
const orderSchema = new mongoose.Schema({
  orderId:    { type: String, required: true, unique: true },
  telegramId: { type: Number, required: true },
  userChatId: { type: Number, required: true },
  lashType:   String,
  lashStyle:  String,
  length:     String,
  band:       String,
  qty:        Number,
  name:       String,
  phone:      String,
  price:      String,
  method:     { type: String, enum: ['Pickup', 'Delivery'] },
  location:   { latitude: Number, longitude: Number },
  status: {
    type:    String,
    enum:    ['new', 'confirmed', 'skipped_payment', 'out', 'completed', 'cancelled'],
    default: 'new',
  },
  paymentStatus: { type: String, enum: ['pending', 'paid', 'skipped', 'rejected'], default: 'pending' },
  awaitingPrice:        { type: Boolean, default: false },
  awaitingPayment:      { type: Number,  default: null },
  awaitingRejectReason: { type: Boolean, default: false },
  awaitingLocation:     { type: Boolean, default: false },
}, { timestamps: true });

const Order = mongoose.model('Order', orderSchema);

// ── Product price schema ──────────────────────────────────────────────
const productSchema = new mongoose.Schema({
  lashType:  { type: String, required: true, unique: true },
  price:     { type: Number, required: true },
  currency:  { type: String, default: 'GHS' },
  updatedBy: String,
}, { timestamps: true });

const Product = mongoose.model('Product', productSchema);

// ===================================================================
// GROQ AI CLIENT
// ===================================================================
const groq = new Groq({ apiKey: GROQ_API_KEY });

const AI_SYSTEM_PROMPT = `You are "Lumi" 💕, the AI lash stylist for Fy Lashes — a premium lash shop in Ghana.

Personality: warm, bubbly, concise (under 130 words). Use light emojis naturally.

Your expertise:
1. STYLE RECOMMENDATIONS — match lash to eye shape (almond, round, hooded, monolid, downturned) and occasion (everyday, date night, party, wedding, festival). Ask a clarifying question if needed.
2. FAQS — lashes last 20–25 wears with care | latex-free & hypoallergenic | delivery 1–3 days city / 3–5 days national | payment via MoMo | unopened returns within 7 days.
3. AFTERCARE — peel from outer corner inward | clean with oil-free micellar water | store in original tray | wait 30 sec after glue application before placing | avoid sleeping in lashes.
4. COMPLAINTS — lead with empathy, ask for order ID, never promise refunds directly, say "our team will reach out within 24 hours".

Products and their current prices are injected dynamically from the database below — always use those prices, never guess or use old prices.
Shop location: ${SHOP_LOCATION}.

To place an order, tell the customer to type /start or say Hi.
Use plain text only — no markdown bold, no asterisks.`;

// ===================================================================
// EXPRESS + WEBHOOK
// ===================================================================
const app = express();
app.use(express.json());
app.get('/', (req, res) => res.status(200).send('✅ Fy Lashes Bot running'));

const bot = new TelegramBot(BOT_TOKEN);
bot.setWebHook(`${SERVER_URL}/bot${BOT_TOKEN}`);
app.post(`/bot${BOT_TOKEN}`, (req, res) => { bot.processUpdate(req.body); res.sendStatus(200); });
console.log(`🔹 Webhook: ${SERVER_URL}/bot${BOT_TOKEN}`);

// ===================================================================
// CATALOG
// ===================================================================
const LASH_TYPES = [
  '🌿 Natural Lashes',
  '🪶 Wispy Lashes',
  '💋 Dramatic Lashes',
  '🎨 Colored Lashes',
  '👁️ Bottom Lashes',
  '🧴 Accessories',
];

const LASH_STYLES = {
  '🌿 Natural Lashes':  ['Flutter Natural', 'Baby Doll', 'Everyday Soft', 'Barely There'],
  '🪶 Wispy Lashes':    ['Wispy Cat Eye', '5D Mink Wispy', 'Feathery Flirt', 'Open Eye Wispy'],
  '💋 Dramatic Lashes': ['Glam Volume', 'Full Drama', 'Stage Glam', 'Bold Cat Eye'],
  '🎨 Colored Lashes':  ['Purple Ombre', 'Brown Ombre', 'Blue Tips', 'Red Glam'],
  '👁️ Bottom Lashes':   ['Natural Bottom', 'Wispy Bottom', 'Dramatic Bottom'],
  '🧴 Accessories':     ['Lash Glue Clear', 'Lash Glue Black', 'Applicator Tweezers', 'Lash Case'],
};

const LASH_LENGTHS = ['10mm', '12mm', '14mm', '16mm', '18mm'];
const BANDS        = ['Clear Band', 'Black Band'];

// ===================================================================
// IN-MEMORY STATE
// ===================================================================
const userStates  = {};
const ordersCache = {};

async function loadActiveOrders() {
  const active = await Order.find({
    status: { $in: ['new', 'confirmed', 'skipped_payment'] },
  }).lean();
  for (const o of active) ordersCache[o.orderId] = o;
  console.log(`📦 Loaded ${active.length} active orders from DB`);
}

// ===================================================================
// HELPERS
// ===================================================================
function chunkArray(arr, size) {
  const r = [];
  for (let i = 0; i < arr.length; i += size) r.push(arr.slice(i, i + size));
  return r;
}

function genOrderId() {
  return `FY-${Date.now()}`;
}

function sendNewOrderButton(chatId) {
  bot.sendMessage(chatId, '💕 Tap below to place another order:', {
    reply_markup: {
      inline_keyboard: [[{ text: '🛍️ New Order', callback_data: 'neworder' }]],
    },
  });
}

function getOrderSummary(order) {
  const priceLine = order.price
    ? `💰 Price:  GHS ${order.price} x${order.qty} = GHS ${(parseFloat(order.price) * order.qty).toFixed(2)}\n`
    : `💰 Price:  Pending confirmation\n`;
  return (
    '\n💕 *ORDER SUMMARY — Fy Lashes*\n' +
    '━━━━━━━━━━━━━━━━━━\n' +
    `🆔 Order ID: \`${order.orderId}\`\n\n` +
    `👁️ Type:   ${order.lashType}\n` +
    `✨ Style:  ${order.lashStyle}\n` +
    `📏 Length: ${order.length}\n` +
    `🎀 Band:   ${order.band}\n` +
    `🔢 Qty:    ${order.qty}\n` +
    priceLine +
    `\n👤 Name:   ${order.name}\n` +
    `📞 Phone:  ${order.phone}\n` +
    '━━━━━━━━━━━━━━━━━━'
  );
}

function buildFinalSummary(order, method, locationDetail) {
  const payStatus = order.status === 'skipped_payment' ? 'SKIPPED ⚠️' : 'PAID ✅';
  const loc = method === 'Pickup'
    ? `📍 Pickup: ${SHOP_LOCATION}`
    : `🚚 Delivery: [View on Map](${locationDetail})`;
  return (
    '\n✅ *ORDER COMPLETED — Fy Lashes* 💕\n' +
    '━━━━━━━━━━━━━━━━━━\n' +
    `🆔 Order ID: \`${order.orderId}\`\n` +
    `👁️ Type:   ${order.lashType}\n` +
    `✨ Style:  ${order.lashStyle}\n` +
    `📏 Length: ${order.length}\n` +
    `🎀 Band:   ${order.band}\n` +
    `🔢 Qty:    ${order.qty}\n` +
    `👤 Name:   ${order.name}\n` +
    `📞 Phone:  ${order.phone}\n` +
    `💰 Price:  GHS ${order.price || 'TBC'}\n` +
    `📦 Method: ${method}\n` +
    `${loc}\n` +
    `🏷️ Status: ${payStatus}\n` +
    '━━━━━━━━━━━━━━━━━━'
  );
}

function sendOrderToAdmin(order) {
  const priceNote = order.price
    ? `💰 Price:  GHS ${order.price} x${order.qty} = GHS ${(parseFloat(order.price) * order.qty).toFixed(2)} ✅ (from DB)\n`
    : `💰 Price:  ⚠️ Not set — use /setprice ${order.lashType} <amount>\n`;

  const text =
    '\n🟡 *NEW ORDER — Fy Lashes*\n' +
    '━━━━━━━━━━━━━━━━━━\n' +
    `🆔 Order ID: \`${order.orderId}\`\n` +
    `👁️ Type:   ${order.lashType}\n` +
    `✨ Style:  ${order.lashStyle}\n` +
    `📏 Length: ${order.length}\n` +
    `🎀 Band:   ${order.band}\n` +
    `🔢 Qty:    ${order.qty}\n` +
    priceNote +
    `👤 Name:   ${order.name}\n` +
    `📞 Phone:  ${order.phone}\n` +
    '━━━━━━━━━━━━━━━━━━';

  const confirmLabel = order.price
    ? `✅ Confirm Order (GHS ${order.price})`
    : '✅ Confirm & Set Price';

  bot.sendMessage(ADMIN_CHAT_ID, text, {
    parse_mode: 'Markdown',
    reply_markup: {
      inline_keyboard: [
        [{ text: confirmLabel,      callback_data: `confirm_${order.orderId}` }],
        [{ text: '❌ Out of Stock', callback_data: `out_${order.orderId}` }],
      ],
    },
  });
}

function sendPriceToUser(order) {
  bot.sendMessage(order.userChatId,
    `✅ Great news! Your order *${order.orderId}* is available!\n\n💰 Price: *GHS ${order.price}*\n\nWould you like to proceed?`,
    {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [{ text: '✅ Yes, Proceed', callback_data: `yes_${order.orderId}` }],
          [{ text: '❌ Cancel',       callback_data: `no_${order.orderId}` }],
        ],
      },
    }
  );
}

function sendPaymentOptions(chatId, orderId) {
  bot.sendMessage(chatId,
    `💳 *Make Payment*\n\n📞 MoMo: 0546768004\n👤 Account Name: Fati\n\nSend a *screenshot* of your payment receipt, or tap Skip.`,
    {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [[{ text: '⏭️ Skip Payment', callback_data: `skippay_${orderId}` }]],
      },
    }
  );
}

// ── Update order in both cache and DB ─────────────────────────────
async function updateOrder(orderId, updates) {
  Object.assign(ordersCache[orderId], updates);
  await Order.updateOne({ orderId }, { $set: updates });
}

// ── Upsert customer in DB ─────────────────────────────────────────
async function upsertCustomer(from) {
  return Customer.findOneAndUpdate(
    { telegramId: from.id },
    {
      telegramId: from.id,
      firstName:  from.first_name,
      lastName:   from.last_name,
      username:   from.username,
    },
    { upsert: true, new: true }
  );
}

// ===================================================================
// GROQ AI HANDLER — DB-AWARE
// ===================================================================
async function handleAIMessage(chatId, telegramId, userText) {
  try {
    bot.sendChatAction(chatId, 'typing');

    const customer = await Customer.findOne({ telegramId });
    const history  = (customer?.aiHistory || []).slice(-14).map(h => ({
      role:    h.role,
      content: h.content,
    }));

    // Fetch live prices from DB
    const allPrices = await Product.find().sort({ lashType: 1 }).lean();
    let pricesContext = '';
    if (allPrices.length) {
      const priceLines = allPrices.map(p => `- ${p.lashType}: GHS ${p.price}`).join('\n');
      pricesContext = `\n\nCURRENT PRICE LIST FROM DATABASE (use these exact prices):\n${priceLines}`;
    } else {
      pricesContext = '\n\nNo prices have been set in the database yet. Tell the customer to contact the shop for pricing.';
    }

    // Fetch this customer's real orders
    const customerOrders = await Order.find({ telegramId })
      .sort({ createdAt: -1 })
      .limit(5)
      .lean();

    let ordersContext = '';
    if (customerOrders.length) {
      const lines = customerOrders.map(o =>
        `- Order ${o.orderId}: ${o.lashType} / ${o.lashStyle} / ${o.length} / ${o.band} x${o.qty} | Status: ${o.status} | Price: ${o.price ? 'GHS ' + o.price : 'pending'} | Payment: ${o.paymentStatus} | Method: ${o.method || 'not chosen yet'} | Placed: ${new Date(o.createdAt).toLocaleDateString()}`
      ).join('\n');
      ordersContext = `\n\nTHIS CUSTOMER'S REAL ORDERS FROM DATABASE:\n${lines}\n\nUse this data to answer questions about their orders accurately. Never make up order details.`;
    } else {
      ordersContext = '\n\nThis customer has no orders in the database yet.';
    }

    const dynamicPrompt = AI_SYSTEM_PROMPT + pricesContext + ordersContext;

    const completion = await groq.chat.completions.create({
      model:       process.env.GROQ_MODEL || 'llama-3.1-8b-instant',
      max_tokens:  300,
      temperature: 0.75,
      messages: [
        { role: 'system', content: dynamicPrompt },
        ...history,
        { role: 'user', content: userText },
      ],
    });

    const reply = completion.choices[0]?.message?.content?.trim()
      || "I'm having a little moment! Try again 💕";

    await Customer.updateOne(
      { telegramId },
      {
        $push: {
          aiHistory: {
            $each: [
              { role: 'user',      content: userText },
              { role: 'assistant', content: reply },
            ],
            $slice: -20,
          },
        },
      }
    );

    bot.sendMessage(chatId, reply);
  } catch (err) {
    console.error('Groq error:', err.message);
    bot.sendMessage(chatId, "I'm having a little glitch! Try again in a moment 💕");
  }
}

// ===================================================================
// MESSAGE HANDLER
// ===================================================================
bot.on('message', async (msg) => {
  const chatId = msg.chat.id;
  const text   = msg.text ? msg.text.trim() : null;

  if (!text && !msg.photo && !msg.location) return;

  if (msg.from) upsertCustomer(msg.from).catch(() => {});

  // ─── ADMIN: /setprice command ─────────────────────────────
  if (chatId.toString() === ADMIN_CHAT_ID && text && text.startsWith('/setprice')) {
    const parts  = text.replace('/setprice', '').trim();
    const tokens = parts.split(' ');
    const price  = parseFloat(tokens[tokens.length - 1]);
    const lashType = tokens.slice(0, -1).join(' ').trim();

    if (!lashType || isNaN(price) || price <= 0) {
      bot.sendMessage(ADMIN_CHAT_ID,
        '❌ Wrong format. Use:\n/setprice Natural Lashes 45\n/setprice Wispy Lashes 55'
      );
      return;
    }

    await Product.findOneAndUpdate(
      { lashType },
      { lashType, price, currency: 'GHS', updatedBy: msg.from?.username || 'admin' },
      { upsert: true, new: true }
    );

    bot.sendMessage(ADMIN_CHAT_ID,
      `✅ Price updated!\n\n${lashType}: GHS ${price}\n\nLumi will now quote this price to customers.`
    );
    return;
  }

  // ─── ADMIN: /prices command ───────────────────────────────
  if (chatId.toString() === ADMIN_CHAT_ID && text === '/prices') {
    const allPrices = await Product.find().sort({ lashType: 1 }).lean();
    if (!allPrices.length) {
      bot.sendMessage(ADMIN_CHAT_ID,
        '📋 No prices set yet.\n\nUse /setprice to add prices:\n/setprice Natural Lashes 45'
      );
      return;
    }
    const list = allPrices.map(p => `• ${p.lashType}: GHS ${p.price}`).join('\n');
    bot.sendMessage(ADMIN_CHAT_ID,
      `📋 *Fy Lashes — Price List*\n━━━━━━━━━━━━━━━━━━\n${list}\n━━━━━━━━━━━━━━━━━━\n\nEdit with /setprice`,
      { parse_mode: 'Markdown' }
    );
    return;
  }

  // ─── ADMIN: type price after confirming ──────────────────
  if (chatId.toString() === ADMIN_CHAT_ID && text) {
    const awaitPrice  = Object.values(ordersCache).find(o => o.awaitingPrice);
    const awaitReject = Object.values(ordersCache).find(o => o.awaitingRejectReason);

    if (awaitPrice) {
      await updateOrder(awaitPrice.orderId, {
        price: text, awaitingPrice: false, status: 'confirmed',
      });
      sendPriceToUser(ordersCache[awaitPrice.orderId]);
      bot.sendMessage(ADMIN_CHAT_ID, `💚 Price GHS ${text} sent for order ${awaitPrice.orderId}`);
      return;
    }

    if (awaitReject) {
      await updateOrder(awaitReject.orderId, {
        awaitingRejectReason: false,
        awaitingPayment: awaitReject.userChatId,
      });
      bot.sendMessage(awaitReject.userChatId,
        `❌ Payment rejected.\nReason: ${text}\n\nPlease resend your screenshot or skip payment.`,
        {
          reply_markup: {
            inline_keyboard: [[{ text: '⏭️ Skip Payment', callback_data: `skippay_${awaitReject.orderId}` }]],
          },
        }
      );
      bot.sendMessage(ADMIN_CHAT_ID, `ℹ️ Rejection sent for order ${awaitReject.orderId}.`);
      return;
    }
  }

  // ─── Payment screenshot ───────────────────────────────────
  if (msg.photo) {
    const order = Object.values(ordersCache).find(o => o.awaitingPayment === chatId);
    if (!order) return;
    const fileId = msg.photo[msg.photo.length - 1].file_id;
    bot.sendPhoto(ADMIN_CHAT_ID, fileId, {
      caption: `💳 PAYMENT PROOF — Fy Lashes\nOrder: ${order.orderId}\nCustomer: ${order.name}\nPhone: ${order.phone}`,
      reply_markup: {
        inline_keyboard: [
          [{ text: '✅ Approve Payment', callback_data: `approve_${order.orderId}` }],
          [{ text: '❌ Reject Payment',  callback_data: `reject_${order.orderId}` }],
        ],
      },
    });
    bot.sendMessage(chatId, '⏳ Payment proof sent! Waiting for admin approval 💕');
    await updateOrder(order.orderId, { awaitingPayment: null });
    return;
  }

  // ─── Location (delivery) ──────────────────────────────────
  if (msg.location) {
    const order = Object.values(ordersCache).find(o => o.userChatId === chatId && o.awaitingLocation);
    if (!order) return;
    const mapsLink = `https://www.google.com/maps?q=${msg.location.latitude},${msg.location.longitude}`;

    await updateOrder(order.orderId, {
      awaitingLocation: false,
      location: { latitude: msg.location.latitude, longitude: msg.location.longitude },
      status: 'completed',
    });

    bot.sendMessage(ADMIN_CHAT_ID,
      `📍 Delivery location for ${order.orderId}:\n[View on Map](${mapsLink})`,
      { parse_mode: 'Markdown' }
    );

    const finalSummary = buildFinalSummary(ordersCache[order.orderId], 'Delivery', mapsLink);
    bot.sendMessage(order.userChatId, finalSummary, { parse_mode: 'Markdown' });
    bot.sendMessage(ADMIN_CHAT_ID,    finalSummary, { parse_mode: 'Markdown' });
    sendNewOrderButton(order.userChatId);
    delete ordersCache[order.orderId];
    return;
  }

  // ─── START / WELCOME ─────────────────────────────────────
  if (/hi|hello|hey|\/start/i.test(text)) {
    userStates[chatId] = { step: 'lashType' };
    return bot.sendMessage(chatId,
      '✨ *Welcome to Fy Lashes!* 💕\n\nPremium lashes for every look!\n\nSay *Hi* anytime to chat with Lumi, our AI stylist 😍\n\nSelect a lash type to place an order:',
      {
        parse_mode: 'Markdown',
        reply_markup: { keyboard: chunkArray(LASH_TYPES, 2), resize_keyboard: true },
      }
    );
  }

  const state = userStates[chatId];

  // STEP: lashType
  if (state && state.step === 'lashType') {
    if (!LASH_TYPES.includes(text)) {
      return bot.sendMessage(chatId, '👆 Please choose a lash type from the buttons:', {
        reply_markup: { keyboard: chunkArray(LASH_TYPES, 2), resize_keyboard: true },
      });
    }
    state.lashType = text;
    state.step     = 'lashStyle';
    return bot.sendMessage(chatId, `✅ *${text}* selected!\n\nNow pick a style:`, {
      parse_mode: 'Markdown',
      reply_markup: { keyboard: chunkArray(LASH_STYLES[text], 2), resize_keyboard: true },
    });
  }

  // STEP: lashStyle
  if (state && state.step === 'lashStyle') {
    const validStyles = LASH_STYLES[state.lashType] || [];
    if (!validStyles.includes(text)) {
      return bot.sendMessage(chatId, '👆 Please choose a style from the buttons:', {
        reply_markup: { keyboard: chunkArray(validStyles, 2), resize_keyboard: true },
      });
    }
    state.lashStyle = text;
    state.step      = 'length';
    return bot.sendMessage(chatId, `✅ *${text}* selected!\n\n📏 Select a length:`, {
      parse_mode: 'Markdown',
      reply_markup: { keyboard: chunkArray(LASH_LENGTHS, 3), resize_keyboard: true },
    });
  }

  // STEP: length
  if (state && state.step === 'length') {
    if (!LASH_LENGTHS.includes(text)) {
      return bot.sendMessage(chatId, '👆 Please choose a length from the buttons:', {
        reply_markup: { keyboard: chunkArray(LASH_LENGTHS, 3), resize_keyboard: true },
      });
    }
    state.length = text;
    state.step   = 'band';
    return bot.sendMessage(chatId, `✅ *${text}* selected!\n\n🎀 Select band type:`, {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: BANDS.map(b => [{ text: b, callback_data: `band_${b}` }]),
      },
    });
  }

  // STEP: qty
  if (state && state.step === 'qty') {
    const qty = parseInt(text);
    if (!qty || qty < 1) {
      return bot.sendMessage(chatId, '❗ Please enter a valid number e.g. 1, 2, 3');
    }
    state.qty  = qty;
    state.step = 'name';
    return bot.sendMessage(chatId, `✅ *${qty}* pair(s) noted!\n\n👤 Enter your *full name*:`, {
      parse_mode: 'Markdown',
      reply_markup: { remove_keyboard: true },
    });
  }

  // STEP: name
  if (state && state.step === 'name') {
    state.name = text;
    state.step = 'phone';
    return bot.sendMessage(chatId, `✅ Hi *${text}*!\n\n📞 Enter your phone number:`, {
      parse_mode: 'Markdown',
    });
  }

  // STEP: phone → finalize
  if (state && state.step === 'phone') {
    state.phone = text;
    await finalizeOrder(chatId, state, msg.from);
    return;
  }

  // ─── FREE TEXT → GROQ AI (Lumi) ──────────────────────────
  if (text && !text.startsWith('/')) {
    await handleAIMessage(chatId, msg.from.id, text);
  }
});

// ===================================================================
// FINALIZE ORDER
// ===================================================================
async function finalizeOrder(chatId, state, from) {
  const orderId = genOrderId();

  // Look up price from Product DB
  const productPrice = await Product.findOne({ lashType: state.lashType }).lean();
  const priceFromDB  = productPrice ? String(productPrice.price) : null;

  const orderData = {
    orderId,
    userChatId:      chatId,
    telegramId:      from?.id || chatId,
    lashType:        state.lashType,
    lashStyle:       state.lashStyle,
    length:          state.length,
    band:            state.band,
    qty:             state.qty,
    name:            state.name,
    phone:           state.phone,
    price:           priceFromDB,
    status:          'new',
    paymentStatus:   'pending',
    awaitingPrice:   priceFromDB ? false : true,
    awaitingPayment: null,
  };

  await Order.create(orderData);
  ordersCache[orderId] = orderData;
  delete userStates[chatId];

  if (from) {
    await Customer.updateOne(
      { telegramId: from.id, phone: { $exists: false } },
      { $set: { phone: state.phone } }
    );
  }

  bot.sendMessage(chatId, getOrderSummary(orderData), {
    parse_mode: 'Markdown',
    reply_markup: { remove_keyboard: true },
  });
  bot.sendMessage(chatId, "⏳ Your order has been sent to our team. We'll confirm shortly! 💕\n\nWhile you wait, chat with Lumi — our AI stylist 😍");

  sendOrderToAdmin(orderData);
}

// ===================================================================
// CALLBACK HANDLER
// ===================================================================
bot.on('callback_query', async query => {
  const chatId = query.message.chat.id;
  const data   = query.data;

  if (data === 'neworder') {
    userStates[chatId] = { step: 'lashType' };
    bot.sendMessage(chatId, '🛍️ New order! Select lash type:', {
      reply_markup: { keyboard: chunkArray(LASH_TYPES, 2), resize_keyboard: true },
    });
    bot.answerCallbackQuery(query.id);
    return;
  }

  if (data.startsWith('band_')) {
    const band  = data.replace('band_', '');
    const state = userStates[chatId];
    if (state && state.step === 'band') {
      state.band = band;
      state.step = 'qty';
      bot.sendMessage(chatId, `✅ *${band}* selected!\n\n🔢 How many pairs? (type a number)`, {
        parse_mode: 'Markdown',
        reply_markup: { remove_keyboard: true },
      });
    }
    bot.answerCallbackQuery(query.id);
    return;
  }

  if (data.startsWith('skippay_')) {
    const orderId = data.replace('skippay_', '');
    const order   = ordersCache[orderId];
    if (order) {
      await updateOrder(orderId, {
        awaitingPayment: null,
        status:          'skipped_payment',
        paymentStatus:   'skipped',
      });
      bot.sendMessage(order.userChatId, '✅ Payment skipped! How would you like to receive your order?', {
        reply_markup: {
          inline_keyboard: [
            [{ text: '🏪 Pickup',   callback_data: `pickup_${orderId}` }],
            [{ text: '🚚 Delivery', callback_data: `delivery_${orderId}` }],
          ],
        },
      });
      bot.sendMessage(ADMIN_CHAT_ID, `⚠️ User skipped payment for order ${orderId}.`);
    }
    bot.answerCallbackQuery(query.id);
    return;
  }

  const idx     = data.indexOf('_');
  const action  = idx !== -1 ? data.substring(0, idx) : data;
  const orderId = idx !== -1 ? data.substring(idx + 1) : '';
  const order   = ordersCache[orderId];

  if (chatId.toString() === ADMIN_CHAT_ID) {

    if (action === 'confirm' && order) {
      if (order.price) {
        await updateOrder(orderId, { awaitingPrice: false, status: 'confirmed' });
        sendPriceToUser(ordersCache[orderId]);
        bot.sendMessage(ADMIN_CHAT_ID, `💚 Order ${orderId} confirmed at GHS ${order.price}! Customer notified.`);
      } else {
        await updateOrder(orderId, { awaitingPrice: true, status: 'confirmed' });
        bot.sendMessage(ADMIN_CHAT_ID, `💚 Order ${orderId} confirmed!\nReply with the price in GHS:\n\n(Tip: use /setprice ${order.lashType} <amount> to save for future orders)`);
      }
    }

    if (action === 'out' && order) {
      await updateOrder(orderId, { status: 'out' });
      bot.sendMessage(order.userChatId,
        `❌ Sorry, your order *(${orderId})* is out of stock.\nWould you like to order something else?`,
        {
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [[{ text: '🔄 Restart Order', callback_data: 'neworder' }]] },
        }
      );
      bot.sendMessage(ADMIN_CHAT_ID, `ℹ️ Out-of-stock notice sent for ${orderId}.`);
      delete ordersCache[orderId];
    }

    if (action === 'approve' && order) {
      await updateOrder(orderId, { paymentStatus: 'paid' });
      bot.sendMessage(order.userChatId, '✅ Payment confirmed! How would you like to receive your order? 💕', {
        reply_markup: {
          inline_keyboard: [
            [{ text: '🏪 Pickup',   callback_data: `pickup_${orderId}` }],
            [{ text: '🚚 Delivery', callback_data: `delivery_${orderId}` }],
          ],
        },
      });
      bot.sendMessage(ADMIN_CHAT_ID, `ℹ️ Payment approved for ${orderId}.`);
    }

    if (action === 'reject' && order) {
      await updateOrder(orderId, { awaitingRejectReason: true, paymentStatus: 'rejected' });
      bot.sendMessage(ADMIN_CHAT_ID, `📝 Reply with the reason for rejecting payment of ${orderId}:`);
    }

    bot.answerCallbackQuery(query.id);
    return;
  }

  if (!order) { bot.answerCallbackQuery(query.id); return; }

  if (action === 'yes') {
    await updateOrder(orderId, { awaitingPayment: order.userChatId });
    sendPaymentOptions(order.userChatId, orderId);
  }

  if (action === 'no') {
    await updateOrder(orderId, { status: 'cancelled' });
    bot.sendMessage(order.userChatId, `❌ Order *(${orderId})* cancelled. No worries! 💕`, { parse_mode: 'Markdown' });
    sendNewOrderButton(order.userChatId);
    delete ordersCache[orderId];
  }

  if (action === 'pickup' || action === 'delivery') {
    const method = action === 'pickup' ? 'Pickup' : 'Delivery';
    await updateOrder(orderId, { method });

    if (method === 'Delivery') {
      await updateOrder(orderId, { awaitingLocation: true });
      bot.sendMessage(order.userChatId, '📍 Please share your location for delivery:', {
        reply_markup: {
          keyboard: [[{ text: '📍 Share My Location', request_location: true }]],
          resize_keyboard: true,
          one_time_keyboard: true,
        },
      });
      bot.answerCallbackQuery(query.id);
      return;
    }

    await updateOrder(orderId, { status: 'completed' });
    const finalSummary = buildFinalSummary(ordersCache[orderId], 'Pickup', SHOP_LOCATION);
    bot.sendMessage(order.userChatId, finalSummary, { parse_mode: 'Markdown' });
    bot.sendMessage(ADMIN_CHAT_ID,    finalSummary, { parse_mode: 'Markdown' });
    sendNewOrderButton(order.userChatId);
    delete ordersCache[orderId];
  }

  bot.answerCallbackQuery(query.id);
});

// ===================================================================
// START SERVER
// ===================================================================
app.listen(PORT, async () => {
  console.log(`🌸 Fy Lashes Bot running on port ${PORT}`);
  await loadActiveOrders();
});
