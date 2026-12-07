// Fake ConversationRelay client: gets TwiML from /voice, opens the signed WebSocket,
// sends setup and prompts like Twilio, and prints what the server sends back.
const base = process.argv[2] ?? "https://crossed-line.tomerregev.workers.dev";
const from = process.argv[3] ?? "+15550009999";
const prompts = (process.argv[4] ?? "hello?|is that an animal?|why is the courier coming?").split("|");
const sid = "CAsim" + Date.now();
const twiml = await (await fetch(base + "/voice", { method: "POST", body: new URLSearchParams({ CallSid: sid, From: from }) })).text();
const url = twiml.match(/url="([^"]+)"/)[1].replace(/&amp;/g, "&");
const ws = new WebSocket(url);
const t0 = Date.now();
let lastPromptAt = 0, firstTok = 0;
const ms = () => String(Date.now() - t0).padStart(6);
ws.onopen = () => ws.send(JSON.stringify({ type: "setup", callSid: sid, from, to: "+15550000000", direction: "inbound" }));
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.type === "text") {
    if (lastPromptAt && !firstTok) { firstTok = Date.now() - lastPromptAt; console.log(`${ms()}  (first token after prompt: ${firstTok} ms)`); }
    console.log(`${ms()}  text${m.last ? "*" : " "} ${m.token}`);
  } else console.log(`${ms()}  ${m.type} ${JSON.stringify(m).slice(0, 140)}`);
};
ws.onclose = (e) => { console.log(`${ms()}  closed ${e.code}`); process.exit(0); };
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
await sleep(3);
for (const p of prompts) {
  console.log(`${ms()} >>> ${p}`);
  lastPromptAt = Date.now(); firstTok = 0;
  ws.send(JSON.stringify({ type: "prompt", voicePrompt: p, lang: "en-US", last: true }));
  await sleep(4);
}
ws.close(); await sleep(1); process.exit(0);
