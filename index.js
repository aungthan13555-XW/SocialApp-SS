const { Telegraf } = require('telegraf');
const cron = require('node-cron');
const moment = require('moment-timezone');
const fs = require('fs');
const path = require('path');

// --- 基础配置 ---
const BOT_TOKEN = process.env.BOT_TOKEN;
const GROUP_ID = process.env.GROUP_ID; 
const TIMEZONE = 'Asia/Yangon'; // 缅甸时区

const bot = new Telegraf(BOT_TOKEN);

// --- 核心存储（Railway Volume 挂载到 /data）---
const DATA_DIR = process.env.DATA_DIR || '/data';
const STATE_FILE = path.join(DATA_DIR, 'screenshot-state.json');

let allMembers = new Map(); // 记录群里所有发言过的“普通成员” {id: name}
let activeUsers = new Set(); // 记录今天谁发了图或转发了消息
let exemptUsers = new Map(); // 管理员手动设置的永久免检测名单 {id: name}
let stateDate = moment().tz(TIMEZONE).format('YYYY-MM-DD');

function saveState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tempFile = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify({
      date: stateDate,
      allMembers: Array.from(allMembers.entries()),
      activeUsers: Array.from(activeUsers),
      exemptUsers: Array.from(exemptUsers.entries())
    }), 'utf8');
    fs.renameSync(tempFile, STATE_FILE);
  } catch (error) {
    console.error('保存截图检测记录失败，请检查 Railway Volume /data：', error);
  }
}

function loadState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(STATE_FILE)) return;
    const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (Array.isArray(saved.allMembers)) {
      allMembers = new Map(saved.allMembers);
    }
    if (Array.isArray(saved.exemptUsers)) {
      exemptUsers = new Map(saved.exemptUsers);
    }
    const today = moment().tz(TIMEZONE).format('YYYY-MM-DD');
    stateDate = today;
    // 只恢复当天的上传记录，避免把昨天的截图算作今天已完成。
    if (saved.date === today && Array.isArray(saved.activeUsers)) {
      activeUsers = new Set(saved.activeUsers);
    } else {
      activeUsers = new Set();
      saveState();
    }
    console.log(`已恢复截图检测记录：员工 ${allMembers.size} 人，今日已上传 ${activeUsers.size} 人`);
  } catch (error) {
    console.error('读取截图检测记录失败：', error);
  }
}

loadState();

// 1. 自动收集与记录逻辑
bot.on('message', async (ctx, next) => {
  // 只处理指定群组的消息
  if (ctx.chat.id.toString() !== GROUP_ID.toString()) return next();

  const userId = ctx.from.id;
  const firstName = ctx.from.first_name;
  const today = moment().tz(TIMEZONE).format('YYYY-MM-DD');
  if (stateDate !== today) {
    activeUsers.clear();
    stateDate = today;
    saveState();
  }

  // 如果是发图片或转发消息，记为“已完成任务”
  if (ctx.message.photo || ctx.message.forward_date) {
    activeUsers.add(userId);
    saveState();
    console.log(`[已记录完成] ${firstName} (${userId})`);
  }

  // 动态维护“待考核名单”：如果是新面孔，检查是否为普通成员
  if (!allMembers.has(userId)) {
    try {
      const memberStatus = await ctx.getChatMember(userId);
      // 只有身份是 'member' (普通成员) 的人才会被加入考核名单
      // 管理员 (administrator) 和 群主 (creator) 会被跳过
      if (memberStatus.status === 'member') {
        allMembers.set(userId, firstName);
        saveState();
        console.log(`[新成员加入核查名单] ${firstName}`);
      }
    } catch (e) {
      console.error("无法获取成员权限详情:", e);
    }
  }
  return next();
});


// 2. နေ့စဉ် Screenshot သတိပေးချက် — မနက် 10:00 နှင့် ည 10:00 (Yangon time)
// အားလုံးကိုသာ သတိပေးမည်ဖြစ်ပြီး မည်သူ့ကိုမျှ mention/tag မလုပ်ပါ။
const BURMESE_SCREENSHOT_REMINDER =
  `📢 နေ့စဉ် Screenshot သတိပေးချက်\n\n` +
  `ကျေးဇူးပြု၍ နေ့စဉ်အလုပ် Screenshot ကို အချိန်မီ တင်ပေးပါ။\n\n` +
  `⚠️ Screenshot မတင်ပါက Point ဖြတ်တောက်ခြင်း ခံရနိုင်ပါသည်။\n\n` +
  `📌 ဖြတ်တောက်ထားသော Point အားလုံးကို မှတ်တမ်းတင်ထားမည်ဖြစ်ပြီး လစာထုတ်ချိန်တွင် အလိုအလျောက် နုတ်ယူမည်ဖြစ်ပါသည်။`;

cron.schedule('0 10 * * *', async () => {
  try {
    await bot.telegram.sendMessage(GROUP_ID, BURMESE_SCREENSHOT_REMINDER);
    console.log('မနက် 10:00 Screenshot သတိပေးချက် ပို့ပြီးပါပြီ။');
  } catch (error) {
    console.error('မနက်ပိုင်း သတိပေးချက် ပို့ရာတွင် အမှားရှိသည်:', error);
  }
}, { timezone: TIMEZONE });

cron.schedule('0 22 * * *', async () => {
  try {
    await bot.telegram.sendMessage(GROUP_ID, BURMESE_SCREENSHOT_REMINDER);
    console.log('ည 10:00 Screenshot သတိပေးချက် ပို့ပြီးပါပြီ။');
  } catch (error) {
    console.error('ညပိုင်း သတိပေးချက် ပို့ရာတွင် အမှားရှိသည်:', error);
  }
}, { timezone: TIMEZONE });


// 3. 定时检测逻辑：每天中午 12:00 (缅甸时间)
cron.schedule('0 12 * * *', async () => {
  console.log('开始执行中午 12:00 自动核查任务...');
  
  try {
    const today = moment().tz(TIMEZONE).format('YYYY-MM-DD');
    let mentions = "";

    // 遍历所有记录过的普通成员，找出没发图的人
    for (let [id, name] of allMembers) {
      if (!activeUsers.has(id) && !exemptUsers.has(String(id))) {
        // 使用 Markdown 格式强制艾特
        mentions += `[${name}](tg://user?id=${id}) `;
      }
    }

    // 如果有人没完成任务，发送艾特消息
    if (mentions.trim().length > 0) {
      const text = 
        `📢 Daily Task Reminders\n\n` +
        `👤Member：${mentions.trim()}\n` +
        `📅 Date：${today}\n` +
        `🌅 Today： No new images uploaded`;
      
      await bot.telegram.sendMessage(GROUP_ID, text, { parse_mode: 'Markdown' });
      console.log('提醒消息已发出');
    } else {
      console.log('全员已完成任务，无需艾特');
    }

    // 每天重置发图记录，但保留 allMembers 名单以便第二天继续核查
    activeUsers.clear();
    
  } catch (error) {
    console.error('定时任务执行出错:', error);
  }
}, {
  timezone: TIMEZONE
});


// 4. 私聊 /test 测试菜单（仅允许 ADMIN_IDS 中的管理员使用）
// 测试消息只发送给管理员本人，不会发到群里，也不会清空当天 activeUsers。
const ADMIN_IDS = (process.env.ADMIN_IDS || '')
  .split(',')
  .map(value => value.trim())
  .filter(Boolean);


// 管理员永久免检测管理：私聊机器人使用 /exempt <Telegram ID> 和 /unexempt <Telegram ID>
function isAuthorizedAdmin(ctx) {
  return ctx.chat?.type === 'private' && ADMIN_IDS.includes(String(ctx.from.id));
}

bot.command('exempt', async (ctx) => {
  if (!isAuthorizedAdmin(ctx)) {
    return ctx.reply('⛔ Only authorized admins can manage permanent exemptions in private chat.');
  }

  const targetId = (ctx.message.text.split(/\s+/)[1] || '').trim();
  if (!/^\d+$/.test(targetId)) {
    return ctx.reply('Usage: /exempt <Telegram_ID>\nExample: /exempt 7816397159');
  }

  const targetName = allMembers.get(Number(targetId)) || allMembers.get(targetId) || `User ${targetId}`;
  exemptUsers.set(String(targetId), targetName);
  saveState();

  await ctx.reply(
    `✅ Permanent screenshot exemption enabled.\n\n👤 ${targetName}\n🆔 ID: ${targetId}\n\nThis user will be excluded from the 12:00 detection, including after Railway restarts.`
  );
});

bot.command('unexempt', async (ctx) => {
  if (!isAuthorizedAdmin(ctx)) {
    return ctx.reply('⛔ Only authorized admins can manage permanent exemptions in private chat.');
  }

  const targetId = (ctx.message.text.split(/\s+/)[1] || '').trim();
  if (!/^\d+$/.test(targetId)) {
    return ctx.reply('Usage: /unexempt <Telegram_ID>\nExample: /unexempt 7816397159');
  }

  if (!exemptUsers.has(targetId)) {
    return ctx.reply(`ℹ️ ID ${targetId} is not on the permanent exemption list.`);
  }

  const targetName = exemptUsers.get(targetId);
  exemptUsers.delete(targetId);
  saveState();

  await ctx.reply(
    `✅ Permanent screenshot exemption removed.\n\n👤 ${targetName}\n🆔 ID: ${targetId}\n\nThis user will be included in the next 12:00 detection if no screenshot is uploaded.`
  );
});

bot.command('exemptlist', async (ctx) => {
  if (!isAuthorizedAdmin(ctx)) {
    return ctx.reply('⛔ Only authorized admins can view the exemption list in private chat.');
  }

  if (exemptUsers.size === 0) {
    return ctx.reply('📋 Permanent exemption list is empty.');
  }

  const rows = Array.from(exemptUsers.entries()).map(([id, name]) => `👤 ${name}\n🆔 ID: ${id}`);
  await ctx.reply(`📋 Permanent screenshot exemptions\n\n${rows.join('\n\n')}`);
});

const TEST_MENU = {
  reply_markup: {
    inline_keyboard: [
      [{ text: '📢 测试截图提醒', callback_data: 'test_screenshot_reminder' }],
      [{ text: '👤 测试 12:00 未上传截图检测', callback_data: 'test_noon_detection' }]
    ]
  }
};

bot.command('test', async (ctx) => {
  if (ctx.chat.type !== 'private') {
    return ctx.reply('Please use /test in a private chat with this bot.');
  }

  if (!ADMIN_IDS.includes(String(ctx.from.id))) {
    return ctx.reply('⛔ You are not authorized to use this test menu.');
  }

  await ctx.reply(
    '🧪 Screenshot Bot Test Menu\n\n' +
    'Choose a test below. Test results will be sent only to this private chat.\n' +
    'No group message will be sent and daily records will not be reset.',
    TEST_MENU
  );
});

bot.action('test_screenshot_reminder', async (ctx) => {
  if (ctx.chat.type !== 'private' || !ADMIN_IDS.includes(String(ctx.from.id))) {
    return ctx.answerCbQuery('Not authorized.', { show_alert: true });
  }

  await ctx.answerCbQuery('Sending reminder test...');
  await ctx.reply(BURMESE_SCREENSHOT_REMINDER);
});

bot.action('test_noon_detection', async (ctx) => {
  if (ctx.chat.type !== 'private' || !ADMIN_IDS.includes(String(ctx.from.id))) {
    return ctx.answerCbQuery('Not authorized.', { show_alert: true });
  }

  await ctx.answerCbQuery('Running detection preview...');

  const today = moment().tz(TIMEZONE).format('YYYY-MM-DD');
  const pending = [];

  for (const [id, name] of allMembers) {
    if (!activeUsers.has(id) && !exemptUsers.has(String(id))) {
      pending.push({ id, name });
    }
  }

  if (pending.length === 0) {
    return ctx.reply(
      `🧪 12:00 Detection Test\n\n` +
      `📅 Date: ${today}\n\n` +
      `✅ No pending members were found.\n` +
      `All recorded members have uploaded a screenshot, or no members have been recorded yet.\n\n` +
      `ℹ️ This is a private test preview. The group was not notified and daily records were not reset.`
    );
  }

  const memberLines = pending.map(({ id, name }) =>
    `👤 <a href="tg://user?id=${id}">${String(name || 'Employee').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;')}</a>\n🆔 ID: <code>${id}</code>`
  ).join('\n\n');

  await ctx.reply(
    `🧪 12:00 Detection Test\n\n` +
    `📅 Date: ${today}\n\n` +
    `⚠️ Members who have not uploaded a screenshot:\n\n` +
    `${memberLines}\n\n` +
    `📌 Total: ${pending.length} member(s)\n\n` +
    `ℹ️ This is a private test preview. The group was not notified and daily records were not reset.`,
    { parse_mode: 'HTML' }
  );
});


// 5. 启动机器人
bot.launch()
  .then(() => {
    console.log('------------------------------------');
    console.log('✅ 全自动核查机器人已成功启动！');
    console.log('✅ 目标群组 ID:', GROUP_ID);
    console.log('✅ 排除群主和管理员，仅检测普通成员');
    console.log('------------------------------------');
  })
  .catch((err) => {
    console.error('❌ 机器人连接失败:', err);
  });

// 优雅停机处理
process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));