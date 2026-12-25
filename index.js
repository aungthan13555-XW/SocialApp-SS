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

// 第二个机器人专门向 LATE_GROUP_ID 发送未提交 Screenshot 的扣分通知。
// 它只负责发送消息，不启动 polling，避免与主机器人争抢更新。
const LATE_BOT_TOKEN = process.env.LATE_BOT_TOKEN;
const LATE_GROUP_ID = process.env.LATE_GROUP_ID;
const lateBot = LATE_BOT_TOKEN ? new Telegraf(LATE_BOT_TOKEN) : null;

// --- 核心存储（Railway Volume 挂载到 /data）---
const DATA_DIR = process.env.DATA_DIR || '/data';
const STATE_FILE = path.join(DATA_DIR, 'screenshot-state.json');

let allMembers = new Map(); // 记录群里所有发言过的“普通成员” {id: name}
let activeUsers = new Set(); // 记录今天谁发了图或转发了消息
// 持久化统计账本：按员工和 Yangon 日期记录提交、扣分，跨日/重启不丢失。
let submissionLedger = {}; // { [userId]: { [YYYY-MM-DD]: true } }
let deductionLedger = {}; // { [userId]: { [YYYY-MM-DD]: { points: 1, amountKs: 5000 } } }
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
      exemptUsers: Array.from(exemptUsers.entries()),
      submissionLedger,
      deductionLedger
    }), 'utf8');
    fs.renameSync(tempFile, STATE_FILE);
  } catch (error) {
    console.error('保存截图检测记录失败，请检查 Railway Volume /data：', error);
  }
}

function recordSubmission(userId, date) {
  const id = String(userId);
  if (!submissionLedger[id]) submissionLedger[id] = {};
  // 同一员工同一天只计一次；相册多张图也只计一次。
  if (!submissionLedger[id][date]) {
    submissionLedger[id][date] = true;
    saveState();
  }
}

function recordDeductionOnce(userId, date) {
  const id = String(userId);
  if (!deductionLedger[id]) deductionLedger[id] = {};
  // 同一员工同一检测日期只扣一次，重复执行检测不会重复扣分。
  if (deductionLedger[id][date]) return false;
  deductionLedger[id][date] = { points: 1, amountKs: 5000, createdAt: Date.now(), notificationSent: false };
  return true;
}

function getEmployeeStats(userId, nowDate = moment().tz(TIMEZONE)) {
  const id = String(userId);
  const submissions = submissionLedger[id] || {};
  const deductions = deductionLedger[id] || {};
  const today = nowDate.format('YYYY-MM-DD');
  const monthPrefix = nowDate.format('YYYY-MM');
  const weekStart = nowDate.clone().startOf('isoWeek').format('YYYY-MM-DD');
  const weekEnd = nowDate.clone().endOf('isoWeek').format('YYYY-MM-DD');
  const submittedDates = Object.keys(submissions).filter(d => submissions[d]);
  const deductionDates = Object.keys(deductions);
  const pointsFor = d => Number(deductions[d]?.points || 0);
  return {
    currentTotalDeduction: deductionDates.reduce((sum, d) => sum + pointsFor(d), 0),
    todayDeduction: pointsFor(today),
    monthDeduction: deductionDates.filter(d => d.startsWith(monthPrefix)).reduce((sum, d) => sum + pointsFor(d), 0),
    weekSubmissions: submittedDates.filter(d => d >= weekStart && d <= weekEnd).length,
    monthSubmissions: submittedDates.filter(d => d.startsWith(monthPrefix)).length,
    missedDates: deductionDates.length
  };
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
    submissionLedger = saved.submissionLedger && typeof saved.submissionLedger === 'object' ? saved.submissionLedger : {};
    deductionLedger = saved.deductionLedger && typeof saved.deductionLedger === 'object' ? saved.deductionLedger : {};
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

// HTML escaping helper shared by scheduled notifications and private test previews.
function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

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
  const name = [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || `User ${id}`;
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

// 1. 群消息自动登记：老员工只要发过群消息即可补登记；只有发送图片才计为截图提交。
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
      if (ctx.message.photo) {
        activeUsers.add(userId);
        recordSubmission(userId, today);
      }
      if (changed || ctx.message.photo) saveState();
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
    const groupAdminIds = await getCurrentGroupAdminIds();

    // 只检测已登记普通员工；排除群管理员、当天已提交截图者及永久免检人员。
    const pendingMembers = [];
    for (const [id, name] of allMembers) {
      const isAdmin = groupAdminIds.has(String(id));
      const hasUploaded = sameIdSetHas(activeUsers, id);
      const isManuallyExempt = exemptUsers.has(String(id));
      if (!isAdmin && !hasUploaded && !isManuallyExempt) {
        pendingMembers.push({ id: String(id), name: String(name || 'Employee') });
      }
    }

    const escapeHtml = (value) => String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

    if (pendingMembers.length > 0) {
      // 先把本轮实际扣分写入持久化账本，再发通知；重复执行不会重复扣分。
      for (const member of pendingMembers) {
        recordDeductionOnce(member.id, today);
      }
      saveState();
      const deductionNotificationsPending = pendingMembers.filter(({ id }) =>
        deductionLedger[String(id)]?.[today]?.notificationSent !== true
      );

      // 主群：严格按用户确认的格式，不添加 Point 统计字段。
      const memberBlocks = pendingMembers.map(({ id, name }) =>
        `👤 Member: @<a href="tg://user?id=${id}">${escapeHtml(name)}</a>\n` +
        `✍🏻 ID:<a href="tg://user?id=${id}">${escapeHtml(id)}</a>`
      );
      const mainGroupText =
        `📢 Screenshot Reminder\n\n` +
        `📅 Date: ${today}\n` +
        `${memberBlocks.join('\n')}\n` +
        `⚠️ No screenshot submitted.\n` +
        `📌 Total: ${pendingMembers.length} employee(s)`;

      await bot.telegram.sendMessage(GROUP_ID, mainGroupText, {
        parse_mode: 'HTML',
        disable_web_page_preview: true
      });
      console.log(`主群 Screenshot Reminder 已发送，共 ${pendingMembers.length} 人。`);

      // 第二群：统一标题；只对本次新扣分人员发扣分明细，防止重复扣分通知。
      if (!lateBot || !LATE_GROUP_ID) {
        throw new Error('未配置 LATE_BOT_TOKEN 或 LATE_GROUP_ID，第二群扣分通知未发送。');
      }
      if (deductionNotificationsPending.length > 0) {
        const deductionRows = deductionNotificationsPending.map(({ id, name }) => {
          const stats = getEmployeeStats(id, moment.tz(today, 'YYYY-MM-DD', TIMEZONE));
          const userUrl = `tg://user?id=${id}`;
          return (
            `👤 Employee: @<a href="${userUrl}">${escapeHtml(name)}</a> + ` +
            `<a href="${userUrl}">${escapeHtml(id)}</a>\n` +
            `❌ Deducted: 1 Point（5000 KS）\n` +
            `📊 Today's Deduction: ${stats.todayDeduction} Point(s)\n` +
            `📅 Monthly Deduction: ${stats.monthDeduction} Point(s)`
          );
        });
        const lateGroupText =
          `📢 Screenshot Reminder\n\n` +
          `📅 Date: ${today}\n\n` +
          `${deductionRows.join('\n\n')}\n\n` +
          `📌 Total: ${deductionNotificationsPending.length} employee(s)`;
        await lateBot.telegram.sendMessage(LATE_GROUP_ID, lateGroupText, {
          parse_mode: 'HTML',
          disable_web_page_preview: true
        });
        for (const member of deductionNotificationsPending) {
          deductionLedger[String(member.id)][today].notificationSent = true;
        }
        saveState();
        console.log(`第二群扣分通知已发送，本轮扣分通知 ${deductionNotificationsPending.length} 人。`);
      } else {
        console.log('没有待发送的扣分通知，跳过重复通知。');
      }
    } else {
      console.log('全员已完成任务，无需向两个群发送未提交通知。');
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

// 管理员查看员工 Point 与提交统计：/stats <Telegram_ID>
bot.command('stats', async (ctx) => {
  if (!(await requirePrivateAdmin(ctx))) return;
  const targetId = (ctx.message.text.split(/\s+/)[1] || '').trim();
  if (!/^\d+$/.test(targetId)) return ctx.reply('Usage: /stats <Telegram_ID>');
  const name = allMembers.get(Number(targetId)) || allMembers.get(targetId) || `User ${targetId}`;
  const stats = getEmployeeStats(targetId);
  await ctx.reply(
    `📊 Employee Statistics\n\n` +
    `👤 ${name}\n🆔 ID: ${targetId}\n\n` +
    `⭐ Current Total Deduction: ${stats.currentTotalDeduction} Point(s)\n` +
    `📍 Today's Deduction: ${stats.todayDeduction} Point(s)\n` +
    `📅 This Month's Deduction: ${stats.monthDeduction} Point(s)\n\n` +
    `📤 This Week's Submissions: ${stats.weekSubmissions}\n` +
    `📤 This Month's Submissions: ${stats.monthSubmissions}\n` +
    `⚠️ Missed Dates: ${stats.missedDates}\n\n` +
    `Each missed noon check deducts 1 Point (5000 KS), at most once per employee per date.`
  );
});

const TEST_MENU = {
  reply_markup: {
    inline_keyboard: [
      [{ text: '📢 测试截图提醒', callback_data: 'test_screenshot_reminder' }],
      [{ text: '👤 测试 12:00 未上传截图检测', callback_data: 'test_noon_detection' }],
      [{ text: '💸 测试扣分及第二群通知', callback_data: 'test_deduction_second_group' }]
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
    'Choose a test below. Reminder and detection previews stay in this private chat.\n' +
    'The deduction test sends a clearly marked TEST message to the second group only. No real points are deducted and daily records are not reset.',
    TEST_MENU
  );
});

async function safeAnswerTestCallback(ctx, text) {
  try {
    await ctx.answerCbQuery(text);
  } catch (error) {
    // Telegram may expire an old callback query; do not let that stop the test.
    console.warn('[TEST] Callback acknowledgement failed:', error.message);
  }
}

async function authorizeTestCallback(ctx) {
  if (!ctx.chat || ctx.chat.type !== 'private') {
    await ctx.reply('Please use the test menu in a private chat with this bot.');
    return false;
  }
  if (!(await isAuthorizedAdmin(ctx))) {
    await ctx.reply('⛔ Only group administrators can use this test menu.');
    return false;
  }
  return true;
}

bot.action('test_screenshot_reminder', async (ctx) => {
  // Acknowledge immediately, before any Telegram API/admin lookup.
  await safeAnswerTestCallback(ctx, 'Sending reminder test...');
  try {
    if (!(await authorizeTestCallback(ctx))) return;
    await ctx.reply(BURMESE_SCREENSHOT_REMINDER);
  } catch (error) {
    console.error('[TEST] Screenshot reminder test failed:', error);
    try { await ctx.reply('❌ Test failed. Please check Railway Deploy Logs.'); } catch (_) {}
  }
});

bot.action('test_noon_detection', async (ctx) => {
  // Acknowledge immediately so Telegram does not expire the callback while
  // the bot checks group administrators and builds the private preview.
  await safeAnswerTestCallback(ctx, 'Running detection preview...');
  try {
    if (!(await authorizeTestCallback(ctx))) return;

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

    const memberBlocks = pending.map(({ id, name }) => {
      const userId = escapeHtml(id);
      const userName = escapeHtml(name || 'Employee');
      return `👤 Member: @<a href="tg://user?id=${userId}">${userName}</a>\n` +
        `✍🏻 ID:<a href="tg://user?id=${userId}">${userId}</a>`;
    });

    await ctx.reply(
      `🧪 Screenshot Reminder Preview\n\n` +
      `📢 Screenshot Reminder\n\n` +
      `📅 Date: ${today}\n` +
      `${memberBlocks.join('\n')}\n` +
      `⚠️ No screenshot submitted.\n` +
      `📌 Total: ${pending.length} employee(s)\n\n` +
      `ℹ️ Private preview only. No group message, deduction, or daily reset was performed.`,
      { parse_mode: 'HTML' }
    );
  } catch (error) {
    console.error('[TEST] Noon detection preview failed:', error);
    try {
      await ctx.reply('❌ 12:00 detection test failed. Please check Railway Deploy Logs.');
    } catch (_) {}
  }
});



// 第三项测试：模拟扣分并向第二群发送明确标记的测试通知。
// 不写入 deductionLedger，不执行真实扣分，不重置当天提交记录。
bot.action('test_deduction_second_group', async (ctx) => {
  await safeAnswerTestCallback(ctx, 'Sending second-group deduction test...');
  try {
    if (!(await authorizeTestCallback(ctx))) return;

    if (!LATE_BOT_TOKEN || !LATE_GROUP_ID || !lateBot) {
      return ctx.reply('❌ 第二群测试失败：请检查 LATE_BOT_TOKEN 和 LATE_GROUP_ID 是否已配置。');
    }

    const today = moment().tz(TIMEZONE).format('YYYY-MM-DD');
    const groupAdminIds = await getCurrentGroupAdminIds();
    let candidates = [];

    // 优先使用当前12:00检测逻辑筛出的未提交普通员工。
    for (const [id, name] of allMembers) {
      if (!groupAdminIds.has(String(id)) &&
          !sameIdSetHas(activeUsers, id) &&
          !exemptUsers.has(String(id))) {
        candidates.push({ id: String(id), name: String(name || 'Employee') });
      }
    }

    // 即使当前无人欠交，也允许用一名普通员工演示通知格式。
    if (candidates.length === 0) {
      for (const [id, name] of allMembers) {
        if (!groupAdminIds.has(String(id)) && !exemptUsers.has(String(id))) {
          candidates.push({ id: String(id), name: String(name || 'Employee') });
          break;
        }
      }
    }

    if (candidates.length === 0) {
      return ctx.reply('❌ 没有可用于测试的普通员工记录。请先登记至少一名员工。');
    }

    const testMember = candidates[0];
    const stats = getEmployeeStats(testMember.id);
    const userId = escapeHtml(testMember.id);
    const userName = escapeHtml(testMember.name);
    const userUrl = `tg://user?id=${userId}`;

    const testMessage =
      `📢 Screenshot Reminder\n\n` +
      `📅 Date: ${today}\n\n` +
      `🧪 TEST ONLY — No real deduction\n\n` +
      `👤 Employee: @<a href="${userUrl}">${userName}</a> + ` +
      `<a href="${userUrl}">${userId}</a>\n` +
      `❌ Simulated Deduction: 1 Point（5000 KS）\n` +
      `📊 Today's Deduction (including this test): ${stats.todayDeduction + 1} Point(s)\n` +
      `📅 Monthly Deduction (including this test): ${stats.monthDeduction + 1} Point(s)\n\n` +
      `📌 Total: 1 employee(s)\n\n` +
      `ℹ️ Test notification only. No Point ledger was changed.`;

    await lateBot.telegram.sendMessage(LATE_GROUP_ID, testMessage, {
      parse_mode: 'HTML',
      disable_web_page_preview: true
    });

    await ctx.reply(
      `✅ 第二群扣分通知测试已发送。\n\n` +
      `👤 Employee: ${testMember.name}\n` +
      `🆔 ID: ${testMember.id}\n` +
      `💸 模拟扣分：1 Point（5000 KS）\n\n` +
      `⚠️ 这是测试消息，没有实际扣分，也没有修改提交记录。`
    );
  } catch (error) {
    console.error('[TEST] Second-group deduction notification test failed:', error);
    try {
      await ctx.reply('❌ 第二群扣分通知测试失败。请检查 Railway Deploy Logs，以及第二群机器人权限和配置。');
    } catch (_) {}
  }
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