import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { runInNewContext } from "node:vm";
import { createTriageServer } from "./server.mjs";

const server = createTriageServer();
const fallback = { status: "manual_review", topic: null, draft: null };

before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
});

after(async () => {
  if (!server.listening) return;
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
});

async function post(body) {
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  return { status: response.status, body: await response.json() };
}

test("POST /api/triage returns the validated topic and draft", async () => {
  const response = await post(JSON.stringify({ text: "Когда будет доставка?" }));
  assert.deepEqual(response, {
    status: 200,
    body: {
      status: "ready",
      topic: "delivery",
      draft: "Спасибо за обращение. Уточним детали заявки.",
    },
  });
});

test("POST /api/triage rejects invalid request bodies", async (t) => {
  const inputs = ["", "{", "null", "{}", '{"text":42}', '{"text":""}', '{"text":"  \\n  "}'];
  for (const body of inputs) {
    await t.test(JSON.stringify(body), async () => {
      assert.deepEqual(await post(body), { status: 400, body: { status: "invalid_input" } });
    });
  }
});

test("POST /api/triage returns manual review for each model failure", async (t) => {
  for (const marker of ["[timeout]", "[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
    await t.test(marker, { timeout: 1_000 }, async () => {
      assert.deepEqual(await post(JSON.stringify({ text: marker })), { status: 200, body: fallback });
    });
  }
});

async function openForm(fetch) {
  const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  const result = { textContent: "" };
  const message = { value: "" };
  let submit;
  const form = {
    addEventListener(event, handler) {
      if (event === "submit") submit = handler;
    },
  };
  const elements = { form, "#message": message, "#result": result };
  runInNewContext(script, { document: { querySelector: (selector) => elements[selector] }, fetch });
  return {
    result,
    submit(text) {
      message.value = text;
      return submit({ preventDefault() {} });
    },
  };
}

function reply(body) {
  return { ok: true, status: 200, json: async () => body };
}

test("the page clears the previous draft for blank input and manual review", async () => {
  const ready = { status: "ready", topic: "delivery", draft: "Готовый черновик" };
  let calls = 0;
  const page = await openForm(async (_, options) => {
    calls++;
    return reply(JSON.parse(options.body).text === "[error]" ? fallback : ready);
  });

  await page.submit("Доставка");
  assert.match(page.result.textContent, /Готовый черновик/);
  await page.submit("  \n");
  assert.equal(page.result.textContent, "Введите текст заявки.");
  assert.equal(calls, 1);

  await page.submit("Доставка");
  const failed = page.submit("[error]");
  assert.equal(page.result.textContent, "Разбираем заявку…");
  await failed;
  assert.match(page.result.textContent, /подготовьте ответ вручную/);
  assert.doesNotMatch(page.result.textContent, /Готовый черновик/);
});

test("the page ignores a late result from an earlier request", async () => {
  const pending = new Map();
  const page = await openForm((_, options) => new Promise((resolve) => {
    pending.set(JSON.parse(options.body).text, resolve);
  }));

  const first = page.submit("первая заявка");
  const second = page.submit("вторая заявка");
  pending.get("вторая заявка")(reply({ status: "ready", topic: "pricing", draft: "Свежий черновик" }));
  await second;
  assert.match(page.result.textContent, /Стоимость[\s\S]*Свежий черновик/);
  pending.get("первая заявка")(reply(fallback));
  await first;
  assert.match(page.result.textContent, /Стоимость[\s\S]*Свежий черновик/);
});
