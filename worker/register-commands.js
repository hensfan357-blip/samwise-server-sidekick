// Registers the /chat slash command globally. Run once: DISCORD_BOT_TOKEN=... npm run register
const APP_ID = "1581788215642165341";
const token = process.env.DISCORD_BOT_TOKEN;
if (!token) throw new Error("Set DISCORD_BOT_TOKEN");
const commands = [
  {
    name: "chat",
    description: "Talk to the bot",
    options: [{ type: 3, name: "message", description: "What you want to say", required: true }],
  },
];
const res = await fetch(`https://discord.com/api/v10/applications/${APP_ID}/commands`, {
  method: "PUT",
  headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
  body: JSON.stringify(commands),
});
console.log(res.status, await res.text());
