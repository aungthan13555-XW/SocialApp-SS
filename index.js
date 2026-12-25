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

// --- 成员身份辅助函数 ---
function isGroupAdminStatus(status) {
  return status === 'creator' || status === 'administrator';
}

function isRegularMemberStatus(member) {
  if (!member) return false;
  if (member.status === 'member') return true;
  return member.status === 'restricted' && member.is_member === true;
}

function sameIdSetHas(set, id) {
  const target = String(id);
  for (const value of set) if (String(value) === target) return true;
  return false;
}

// 自动查询群管理员：以 Telegram 群内实际管理员身份为准。
// Railway ADMIN_IDS 仅作为 API 查询失败时的备用管理员/机器人管理权限名单。
async function getCurrentGroupAdminIds() {
  const ids = new Set(ADMIN_IDS.map(String));
  try {
    const admins = await bot.telegram.getChatAdministrators(GROUP_ID);
    for (const admin of admins) {
      if (admin && admin.user && admin.user.id != null) {
        ids.add(String(admin.user.id));
      }
    }
  } catch (error) {
    console.error('获取群管理员名单失败，将使用 ADMIN_IDS 备用名单：', error.message);
  }
  return ids;
}

async function isAuthorizedAdmin(ctx) {
  if (!ctx.from) return false;
  if (ADMIN_IDS.includes(String(ctx.from.id))) return true;
  try {
    const member = await bot.telegram.getChatMember(GROUP_ID, ctx.from.id);
    return isGroupAdminStatus(member.status);
  } catch (error) {
    console.error('验证群管理员身份失败：', error.message);
    return false;
  }
}

function addRegularMember(user) {
  if (!user || user.id == null) return false;
  const id = Number(user.id);
  const name = user.first_name || user.username || `User ${id}`;
  const changed = !allMembers.has(id) || allMembers.get(id) !== name;
  allMembers.set(id, name);
  return changed;
}

function removeMemberFromActiveRoster(userId) {
  const target = String(userId);
  for (const id of allMembers.keys()) {
    if (String(id) === target) allMembers.delete(id);
  }
  for (const id of activeUsers) {
    if (String(id) === target) activeUsers.delete(id);
  }
}

// 1. 群消息自动登记：老员工只要发过群消息即可补登记；发截图则记录当天完成。
bot.on('message', async (ctx, next) => {
  if (!ctx.chat || ctx.chat.id.toString() !== GROUP_ID.toString() || !ctx.from) return next();

  const userId = ctx.from.id;
  const today = moment().tz(TIMEZONE).format('YYYY-MM-DD');
  if (stateDate !== today) {
    activeUsers.clear();
    stateDate = today;
  }

  try {
    const memberStatus = await ctx.getChatMember(userId);
    if (isGroupAdminStatus(memberStatus.status)) {
      // 群管理员自动免检测，不进入普通员工名单。
      removeMemberFromActiveRoster(userId);
      saveState();
      return next();
    }

    if (isRegularMemberStatus(memberStatus)) {
      const changed = addRegularMember(ctx.from);
      if (ctx.message.photo || ctx.message.forward_date) {
        activeUsers.add(userId);
      }
      if (changed || ctx.message.photo || ctx.message.forward_date) saveState();
    }
  } catch (error) {
    console.error('读取发言者群成员身份失败：', error.message);
    // 查询失败时不擅自将用户加入考核名单，避免把管理员误判为普通员工。
  }
  return next();
});

// 2. Telegram 成员状态更新：新员工进群自动登记，管理员身份自动免检，退群/被踢自动移除。
// 必须在 bot.launch 的 allowedUpdates 中订阅 chat_member。
bot.on('chat_member', async (ctx) => {
  const update = ctx.chatMember;
  if (!update || !update.chat || update.chat.id.toString() !== GROUP_ID.toString()) return;

  const user = update.new_chat_member && update.new_chat_member.user;
  if (!user) return;

  const status = update.new_chat_member.status;
  if (isGroupAdminStatus(status)) {
    removeMemberFromActiveRoster(user.id);
    saveState();
    console.log(`[群管理员自动免检测] ${user.first_name || user.id} (${user.id})`);
    return;
  }

  if (isRegularMemberStatus(update.new_chat_member)) {
    if (addRegularMember(user)) {
      saveState();
      console.log(`[新成员自动登记] ${user.first_name || user.id} (${user.id})`);
    }
    return;
  }

  if (status === 'left' || status === 'kicked' ||
      (status === 'restricted' && update.new_chat_member.is_member === false)) {
    removeMemberFromActiveRoster(user.id);
    saveState();
    console.log(`[成员退出/被移除，停止检测] ${user.first_name || user.id} (${user.id})`);
  }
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

    // 每次检测前实时获取群管理员名单，群主/管理员自动永久免检测。
    const groupAdminIds = await getCurrentGroupAdminIds();

    // 遍历已登记的普通成员，排除群管理员及手动永久免检测人员。
    for (let [id, name] of allMembers) {
      const isAdmin = groupAdminIds.has(String(id));
      const hasUploaded = sameIdSetHas(activeUsers, id);
      const isManuallyExempt = exemptUsers.has(String(id));
      if (!isAdmin && !hasUploaded && !isManuallyExempt) {
        const safeName = String(name || 'Employee').replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
        mentions += `[${safeName}](tg://user?id=${id}) `;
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
    stateDate = today;
    saveState(); // 立即保存重置状态，避免 Railway 重启后恢复旧的已上传记录。
    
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
// 私聊管理命令：允许 Railway ADMIN_IDS 或当前 GROUP_ID 中的群主/管理员操作。
async function requirePrivateAdmin(ctx) {
  if (ctx.chat?.type !== 'private') {
    await ctx.reply('Please use this command in a private chat with the bot.');
    return false;
  }
  if (!(await isAuthorizedAdmin(ctx))) {
    await ctx.reply('⛔ Only group administrators can use this command.');
    return false;
  }
  return true;
}

// 老员工补登记：群历史成员无法由 Telegram Bot API 批量枚举，管理员可在私聊补录。
bot.command('register', async (ctx) => {
  if (!(await requirePrivateAdmin(ctx))) return;
  const parts = ctx.message.text.trim().split(/\s+/);
  const targetId = (parts[1] || '').trim();
  const targetName = parts.slice(2).join(' ').trim();
  if (!/^\d+$/.test(targetId) || !targetName) {
    return ctx.reply('Usage: /register <Telegram_ID> <Name>\nExample: /register 123456789 Alex');
  }
  const numericId = Number(targetId);
  allMembers.set(numericId, targetName);
  saveState();
  await ctx.reply(`✅ Employee registered for daily screenshot detection.\n\n👤 ${targetName}\n🆔 ID: ${targetId}\n\nThis employee will be checked at 12:00 unless they upload a screenshot or are a current group admin / exempt user.`);
});

bot.command('unregister', async (ctx) => {
  if (!(await requirePrivateAdmin(ctx))) return;
  const targetId = (ctx.message.text.split(/\s+/)[1] || '').trim();
  if (!/^\d+$/.test(targetId)) {
    return ctx.reply('Usage: /unregister <Telegram_ID>');
  }
  removeMemberFromActiveRoster(targetId);
  saveState();
  await ctx.reply(`✅ ID ${targetId} removed from the screenshot detection roster.`);
});

bot.command('exempt', async (ctx) => {
  if (!(await requirePrivateAdmin(ctx))) return;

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
  if (!(await requirePrivateAdmin(ctx))) return;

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
  if (!(await requirePrivateAdmin(ctx))) return;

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

  if (!(await isAuthorizedAdmin(ctx))) {
    return ctx.reply('⛔ Only group administrators can use this test menu.');
  }

  await ctx.reply(
    '🧪 Screenshot Bot Test Menu\n\n' +
    'Choose a test below. Test results will be sent only to this private chat.\n' +
    'No group message will be sent and daily records will not be reset.',
    TEST_MENU
  );
});

bot.action('test_screenshot_reminder', async (ctx) => {
  if (ctx.chat.type !== 'private' || !(await isAuthorizedAdmin(ctx))) {
    return ctx.answerCbQuery('Not authorized.', { show_alert: true });
  }

  await ctx.answerCbQuery('Sending reminder test...');
  await ctx.reply(BURMESE_SCREENSHOT_REMINDER);
});

bot.action('test_noon_detection', async (ctx) => {
  if (ctx.chat.type !== 'private' || !(await isAuthorizedAdmin(ctx))) {
    return ctx.answerCbQuery('Not authorized.', { show_alert: true });
  }

  await ctx.answerCbQuery('Running detection preview...');

  const today = moment().tz(TIMEZONE).format('YYYY-MM-DD');
  const pending = [];
  const groupAdminIds = await getCurrentGroupAdminIds();

  for (const [id, name] of allMembers) {
    if (!groupAdminIds.has(String(id)) &&
        !sameIdSetHas(activeUsers, id) &&
        !exemptUsers.has(String(id))) {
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
bot.launch({
  allowedUpdates: ['message', 'chat_member', 'callback_query']
})
  .then(() => {
    console.log('------------------------------------');
    console.log('✅ 全自动核查机器人已成功启动！');
    console.log('✅ 目标群组 ID:', GROUP_ID);
    console.log('✅ 自动识别当前群主/管理员并免除截图检测');
    console.log('✅ 订阅 chat_member：新成员自动登记，退出成员自动移除');
    console.log('------------------------------------');
  })
  .catch((err) => {
    console.error('❌ 机器人连接失败:', err);
  });

// 优雅停机处理
process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));