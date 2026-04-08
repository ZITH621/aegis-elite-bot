import { Client, GatewayIntentBits, Events, EmbedBuilder } from "discord.js";
import pg from "pg";

const { Pool } = pg;

if (!process.env.DISCORD_TOKEN) {
  console.error("DISCORD_TOKEN is not set. Please add it to secrets.");
  process.exit(1);
}

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set. Please provision the database.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes("railway")
    ? { rejectUnauthorized: false }
    : false,
});

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS member_points (
      id SERIAL PRIMARY KEY,
      discord_user_id TEXT NOT NULL UNIQUE,
      username TEXT NOT NULL,
      points INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS point_logs (
      id SERIAL PRIMARY KEY,
      discord_user_id TEXT NOT NULL,
      username TEXT NOT NULL,
      action TEXT NOT NULL,
      amount INTEGER NOT NULL,
      reason TEXT,
      performed_by TEXT NOT NULL,
      performed_by_id TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  console.log("Database tables ready.");
}

const PREFIX = "!";

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
  ],
});

async function getOrCreateMember(userId, username) {
  const { rows } = await pool.query(
    `INSERT INTO member_points (discord_user_id, username, points)
     VALUES ($1, $2, 0)
     ON CONFLICT (discord_user_id) DO UPDATE SET username = $2, updated_at = NOW()
     RETURNING *`,
    [userId, username]
  );
  return rows[0];
}

async function adjustPoints(userId, username, delta) {
  const { rows } = await pool.query(
    `INSERT INTO member_points (discord_user_id, username, points)
     VALUES ($1, $2, GREATEST(0, $3))
     ON CONFLICT (discord_user_id) DO UPDATE
       SET points = GREATEST(0, member_points.points + $3),
           username = $2,
           updated_at = NOW()
     RETURNING *`,
    [userId, username, delta]
  );
  return rows[0];
}

async function addLog(userId, username, action, amount, performedBy, performedById, reason) {
  await pool.query(
    `INSERT INTO point_logs (discord_user_id, username, action, amount, reason, performed_by, performed_by_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [userId, username, action, amount, reason || null, performedBy, performedById]
  );
}

async function getPoints(userId) {
  const { rows } = await pool.query(
    "SELECT * FROM member_points WHERE discord_user_id = $1",
    [userId]
  );
  return rows[0] || null;
}

async function getLeaderboard() {
  const { rows } = await pool.query(
    "SELECT * FROM member_points ORDER BY points DESC LIMIT 25"
  );
  return rows;
}

async function getRecentLogs(limit = 15) {
  const { rows } = await pool.query(
    "SELECT * FROM point_logs ORDER BY created_at DESC LIMIT $1",
    [limit]
  );
  return rows;
}

function isAdmin(member) {
  return (
    member.permissions.has("Administrator") ||
    member.permissions.has("ManageGuild") ||
    member.permissions.has("ManageRoles")
  );
}

function parseAmount(str) {
  const n = parseInt(str, 10);
  if (isNaN(n) || n <= 0) return null;
  if (n > 1000000) return null;
  return n;
}

function extractUserId(mention) {
  const match = mention.match(/^<@!?(\d+)>$/);
  return match ? match[1] : null;
}

function formatDate(d) {
  return new Date(d).toLocaleString("en-US", { timeZone: "UTC", hour12: false });
}

async function cmdAddPoints(message, args) {
  if (!isAdmin(message.member)) {
    return message.reply("You need admin permissions to add points.");
  }
  const mention = args[0];
  const amountStr = args[1];
  const reason = args.slice(2).join(" ") || null;
  if (!mention || !amountStr) {
    return message.reply("Usage: `!addpoints @user <amount> [reason]`");
  }
  const targetId = extractUserId(mention);
  if (!targetId) return message.reply("Please mention a valid user.");
  const amount = parseAmount(amountStr);
  if (!amount) return message.reply("Please provide a valid number between 1 and 1,000,000.");
  let targetMember;
  try {
    targetMember = await message.guild.members.fetch(targetId);
  } catch {
    return message.reply("Could not find that member in this server.");
  }
  const updated = await adjustPoints(targetId, targetMember.user.username, amount);
  await addLog(targetId, targetMember.user.username, "add", amount, message.author.username, message.author.id, reason);
  const embed = new EmbedBuilder()
    .setColor(0x00c853)
    .setTitle("Points Added")
    .setDescription(`<@${targetId}> received **+${amount} points**`)
    .addFields(
      { name: "New Total", value: `${updated.points} pts`, inline: true },
      { name: "By", value: `<@${message.author.id}>`, inline: true }
    )
    .setFooter({ text: reason ? `Reason: ${reason}` : "Aegis Elite • Points System" })
    .setTimestamp();
  message.channel.send({ embeds: [embed] });
}

async function cmdRemovePoints(message, args) {
  if (!isAdmin(message.member)) {
    return message.reply("You need admin permissions to remove points.");
  }
  const mention = args[0];
  const amountStr = args[1];
  const reason = args.slice(2).join(" ") || null;
  if (!mention || !amountStr) {
    return message.reply("Usage: `!removepoints @user <amount> [reason]`");
  }
  const targetId = extractUserId(mention);
  if (!targetId) return message.reply("Please mention a valid user.");
  const amount = parseAmount(amountStr);
  if (!amount) return message.reply("Please provide a valid number between 1 and 1,000,000.");
  let targetMember;
  try {
    targetMember = await message.guild.members.fetch(targetId);
  } catch {
    return message.reply("Could not find that member in this server.");
  }
  const before = await getPoints(targetId);
  const actualBefore = before ? before.points : 0;
  const updated = await adjustPoints(targetId, targetMember.user.username, -amount);
  const actualRemoved = actualBefore - updated.points;
  await addLog(targetId, targetMember.user.username, "remove", actualRemoved, message.author.username, message.author.id, reason);
  const embed = new EmbedBuilder()
    .setColor(0xd50000)
    .setTitle("Points Removed")
    .setDescription(`<@${targetId}> lost **${actualRemoved} points**`)
    .addFields(
      { name: "New Total", value: `${updated.points} pts`, inline: true },
      { name: "By", value: `<@${message.author.id}>`, inline: true }
    )
    .setFooter({ text: reason ? `Reason: ${reason}` : "Aegis Elite • Points System" })
    .setTimestamp();
  message.channel.send({ embeds: [embed] });
}

async function cmdPoints(message, args) {
  let targetId;
  let displayName;
  if (args[0]) {
    const uid = extractUserId(args[0]);
    if (!uid) return message.reply("Please mention a valid user.");
    targetId = uid;
    try {
      const m = await message.guild.members.fetch(uid);
      displayName = m.user.username;
    } catch {
      return message.reply("Could not find that member in this server.");
    }
  } else {
    targetId = message.author.id;
    displayName = message.author.username;
  }
  await getOrCreateMember(targetId, displayName);
  const data = await getPoints(targetId);
  const embed = new EmbedBuilder()
    .setColor(0x5c6bc0)
    .setTitle(`${displayName}'s Points`)
    .setDescription(`<@${targetId}> has **${data ? data.points : 0} points**`)
    .setFooter({ text: "Aegis Elite • Points System" })
    .setTimestamp();
  message.channel.send({ embeds: [embed] });
}

async function cmdLeaderboard(message) {
  const rows = await getLeaderboard();
  if (rows.length === 0) {
    return message.reply("No points recorded yet.");
  }
  const medals = ["🥇", "🥈", "🥉"];
  const list = rows
    .map((r, i) => {
      const prefix = medals[i] || `**${i + 1}.**`;
      return `${prefix} <@${r.discord_user_id}> — **${r.points} pts**`;
    })
    .join("\n");
  const embed = new EmbedBuilder()
    .setColor(0xffd600)
    .setTitle("Aegis Elite — Leaderboard")
    .setDescription(list)
    .setFooter({ text: "Aegis Elite • Points System" })
    .setTimestamp();
  message.channel.send({ embeds: [embed] });
}

async function cmdLogs(message) {
  if (!isAdmin(message.member)) {
    return message.reply("You need admin permissions to view logs.");
  }
  const logs = await getRecentLogs(15);
  if (logs.length === 0) {
    return message.reply("No point activity recorded yet.");
  }
  const list = logs
    .map((l) => {
      const sign = l.action === "add" ? "+" : "-";
      return `\`${formatDate(l.created_at)}\` ${sign}${l.amount} to **${l.username}** by **${l.performed_by}**${l.reason ? ` _(${l.reason})_` : ""}`;
    })
    .join("\n");
  const embed = new EmbedBuilder()
    .setColor(0x607d8b)
    .setTitle("Aegis Elite — Recent Point Logs")
    .setDescription(list)
    .setFooter({ text: "Aegis Elite • Points System" })
    .setTimestamp();
  message.channel.send({ embeds: [embed] });
}

async function cmdHelp(message) {
  const embed = new EmbedBuilder()
    .setColor(0x5c6bc0)
    .setTitle("Aegis Elite — Help")
    .addFields(
      { name: "`!points [@user]`", value: "Check your points or another member's points" },
      { name: "`!leaderboard`", value: "See the top members ranked by points" },
      { name: "`!addpoints @user <amount> [reason]`", value: "Add points to a member *(Admin only)*" },
      { name: "`!removepoints @user <amount> [reason]`", value: "Remove points from a member *(Admin only)*" },
      { name: "`!logs`", value: "View recent point activity *(Admin only)*" }
    )
    .setFooter({ text: "Aegis Elite • Points System" })
    .setTimestamp();
  message.channel.send({ embeds: [embed] });
}

client.once(Events.ClientReady, async (c) => {
  await initDb();
  console.log(`Aegis Elite is online as ${c.user.tag}`);
  c.user.setPresence({
    status: "online",
    activities: [{ name: "Join Aegis Elite the best alliance today https://discord.gg/eq7dmgk8WK", type: 3 }],
  });
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  if (!message.guild) return;
  if (!message.content.startsWith(PREFIX)) return;

  const args = message.content.slice(PREFIX.length).trim().split(/\s+/);
  const command = args.shift().toLowerCase();

  try {
    switch (command) {
      case "addpoints":
      case "ap":
        await cmdAddPoints(message, args);
        break;
      case "removepoints":
      case "rp":
        await cmdRemovePoints(message, args);
        break;
      case "points":
      case "p":
        await cmdPoints(message, args);
        break;
      case "leaderboard":
      case "lb":
        await cmdLeaderboard(message);
        break;
      case "logs":
        await cmdLogs(message);
        break;
      case "help":
      case "aegis":
        await cmdHelp(message);
        break;
    }
  } catch (err) {
    console.error(`Error in command ${command}:`, err);
    message.reply("Something went wrong. Please try again.").catch(() => {});
  }
});

client.login(process.env.DISCORD_TOKEN);
