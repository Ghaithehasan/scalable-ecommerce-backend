# المتطلّب الرابع — دليل التجريب اليدوي والعرض

**الغرض:** خطوات منسوخة لتجرّب بنفسك وتعرض على المشرف وتشرح لأصدقائك.
**اقرأ معه:** [شرح التصميم الكامل](requirement-4-ar.md) · [دليل الفرونت](frontend-integration-ar.md)

---

## التحضير

```powershell
# البنية التحتية
cd "C:\nest projects\scalable-ecommerce-backend"
docker compose up -d rabbitmq mailpit

# نافذة ١ — الـ API
npm run build
node dist/main

# نافذة ٢ — العامل
npm run worker
```

| الواجهة | العنوان | الدخول |
| --- | --- | --- |
| **RabbitMQ** | http://localhost:15672 | `guest` / `guest` |
| **صندوق Mailpit** | http://localhost:8025 | — |
| **Mailtrap** | https://mailtrap.io | حسابك |

**افتح واجهة RabbitMQ وبوّب على `Queues`** — ستعرض منها كل شيء.

### حساباتك

| البريد | الدور | كلمة المرور |
| --- | --- | --- |
| `maya.customer@example.com` | CUSTOMER | `DemoCustomer123!` |
| `omar.manager@example.com` | RESPONSIBLE | `DemoManager123!` |

### رمز الدخول

```powershell
$body = '{"email":"maya.customer@example.com","password":"DemoCustomer123!"}'
$r = Invoke-RestMethod -Uri http://127.0.0.1:3000/auth/login -Method Post -Body $body -ContentType 'application/json'
$TOKEN = $r.accessToken
```

---

# القسم الأول: الطابور والعامل

## العرض ١ — البريد يُرسَل في الخلفية

```powershell
$h = @{ Authorization = "Bearer $TOKEN" }
Measure-Command {
  Invoke-RestMethod -Uri http://127.0.0.1:3000/orders -Method Post -Headers $h `
    -Body '{"items":[{"productId":7,"quantity":1}]}' -ContentType 'application/json'
}
```

**ما تقوله:** «لاحظوا الزمن — حوالي ١٥٠ مللي ثانية. الزبون لم ينتظر البريد.»

ثم افتح **Mailtrap** (أو Mailpit) — الرسالة هناك.

## ★ العرض ٢ — إيقاف العامل لا يضيّع أي بريد

هذا أقوى عرض في المتطلّب. رتّب الشاشة: واجهة RabbitMQ على `Queues` في جهة، وPowerShell
في الأخرى.

**الخطوة ١ — أوقف العامل.** في نافذة العامل اضغط `Ctrl+C`.

في واجهة RabbitMQ لاحظ أن `orders.email` صار **Consumers = 0**.

**الخطوة ٢ — أنشئ ثلاثة طلبات:**

```powershell
1..3 | ForEach-Object {
  Invoke-RestMethod -Uri http://127.0.0.1:3000/orders -Method Post -Headers $h `
    -Body '{"items":[{"productId":4,"quantity":1}]}' -ContentType 'application/json' |
    Select-Object orderNumber
}
```

**الخطوة ٣ — أرِهم الطابور.** حدّث واجهة RabbitMQ:

```
orders.email     Ready: 3     Consumers: 0
```

**ما تقوله:** «ثلاث مهام محفوظة في طابور دائم على القرص، ولا أحد يعالجها. لو انطفأ
الخادم الآن وعاد، ستبقى هنا.»

وافتح صندوق البريد — **لم تصل أي رسالة جديدة**.

**الخطوة ٤ — شغّل العامل:**

```powershell
npm run worker
```

**الخطوة ٥ — أرِهم النتيجة.** حدّث RabbitMQ:

```
orders.email     Ready: 0     Consumers: 1
```

وفي صندوق البريد: **ثلاث رسائل جديدة**. وفي سجلّ العامل ثلاثة أسطر `Sent confirmation`.

> **السؤال المتوقّع:** «لماذا لم تضع؟»
> **الجواب:** ثلاثة أشياء مجتمعة — الطابور `durable` فينجو من إعادة تشغيل الوسيط،
> والرسائل `persistent` فتُكتب على القرص، والعامل **لا يؤكّد الاستلام إلا بعد أن
> يُرسل البريد فعلاً**. لو أكّد أولاً لضاعت المهمة بموته.

## العرض ٣ — إعادة المحاولة ثم طابور الرسائل الميتة

**الخطوة ١ — عطّل خادم البريد:**

```powershell
docker compose stop mailpit
```

> إن كنت على Mailtrap، غيّر `MAIL_HOST` في `.env` إلى `invalid.smtp.test` وأعد تشغيل
> العامل، فتحصل على نفس الأثر.

**الخطوة ٢ — أنشئ طلباً** (نفس أمر العرض ١).

**الخطوة ٣ — راقب سجلّ العامل.** كل ١٠ ثوانٍ يظهر سطر:

```
attempt 1 failed (connect ECONNREFUSED 127.0.0.1:1025); retrying shortly
attempt 2 failed ...
attempt 3 failed ...
attempt 4 failed ...
giving up after 5 attempts; moving to orders.email.dlq
```

وفي RabbitMQ شاهد الرسالة تتنقّل: `orders.email` ← `orders.email.retry` ← وتعود ←
وأخيراً `orders.email.dlq`.

**الخطوة ٤ — افحص الرسالة الميتة.** في RabbitMQ: `Queues` ← `orders.email.dlq` ←
`Get messages` ← `Get Message(s)`. سترى في الترويسات:

```
x-attempt     : 5
x-last-error  : connect ECONNREFUSED 127.0.0.1:1025
x-failed-at   : 2026-11-18T...
```

**ما تقوله:** «رسالة فشلت خمس مرّات لا تعلّق بقية الطابور. تُنحّى جانباً **مع سبب
فشلها**، ويبقى الطابور الرئيسي يعمل.»

**الخطوة ٥ — أعد خادم البريد:**

```powershell
docker compose start mailpit
```

وأي رسالة ما زالت في `orders.email.retry` ستصل وحدها.

## العرض ٤ — إعادة رسالة من الطابور الميت

في RabbitMQ: `orders.email.dlq` ← `Get messages` ← اضبط `Ack Mode` على
**`Requeue (nack)`** لتبقى، أو انشرها يدوياً إلى `orders.events` بمفتاح
`order.created` لتُعالَج من جديد.

**ما تقوله:** «الإعادة قرار بشري عمداً. مهمة فشلت خمس مرّات غالباً فيها خلل يحتاج
فحصاً، وإعادتها تلقائياً تعني حلقة لا نهائية.»

---

## جولة في الكود — كيف تبني خدمة خلفية بنفسك

خمس قطع، بهذا الترتيب. (أرقام الأسطر صحيحة وقت كتابة هذا الملف.)

### ① أعلن الحدث — لا تنادِ الطابور مباشرةً

📄 [`src/orders/orders.service.ts:137`](../src/orders/orders.service.ts#L137)

```ts
this.events.emit(ORDER_CREATED_EVENT, this.toOrderCreatedEvent(order, currentUser));
```

**الدرس:** وحدة الطلبات **لا تعرف** أن هناك بريداً. تقول «حدث هذا» فقط. إضافة رسالة
SMS لاحقاً = ملف مستمع جديد وصفر تعديل هنا.

### ② صمّم الطوبولوجيا قبل أي كود

📄 [`src/messaging/topology.ts`](../src/messaging/topology.ts)

ارسم المخطّط أولاً: أين تدخل الرسالة، وإلى أين تذهب عند الفشل، ومتى تستسلم. هذا
الملف **كلّه تسميات وثوابت** — ولا سطر منطق — ومع ذلك هو أهم ملف في القسم.

ثلاثة طوابير: العمل، إعادة المحاولة، والميتة.

### ③ انشر بتأكيد وبدوام

📄 [`src/messaging/rabbitmq.service.ts:78`](../src/messaging/rabbitmq.service.ts#L78) و `:126`

```ts
this.publishChannel = await this.connection.createConfirmChannel();   // ← لا createChannel
```

```ts
channel.publish(exchange, routingKey, body,
  { persistent: true, ... },
  (error) => (error ? reject(error) : resolve()),   // ← ننتظر تأكيد الوسيط
);
```

**الدرس:** على قناة عادية `publish` يعيد `true` فور الكتابة في المقبس — والوسيط قد
يموت بعدها بمللي ثانية. القناة المؤكِّدة تجعلك تعرف أن الرسالة وصلت فعلاً.
و`persistent: true` تكتبها على القرص.

وطابور إعادة المحاولة — الحيلة الذكية في الملف نفسه، السطر **111**:

```ts
await channel.assertQueue(ORDER_EMAIL_RETRY_QUEUE, {
  durable: true,
  messageTtl: RETRY_DELAY_MS,                  // تعيش ١٠ ثوانٍ
  deadLetterExchange: ORDERS_RETRY_EXCHANGE,   // ثم تموت إلى هنا
  deadLetterRoutingKey: 'order.created',       // وهذا يعيدها لطابور العمل
});
```

**لا شيء يستهلك هذا الطابور.** انتهاء المهلة وحده يحرّك الرسالة. هكذا تحصل على
تأخير في RabbitMQ بلا أي إضافة.

### ④ استهلك: أرسل ثم أكّد — لا العكس

📄 [`src/jobs/order-email.consumer.ts:105`](../src/jobs/order-email.consumer.ts#L105)

```ts
const messageId = await this.mail.send({ ... });   // ① أرسل البريد
channel.ack(message);                               // ② ثم فقط أكّد
```

**هذا أهم سطران في المتطلّب كلّه.** `ack` تعني «أيها الوسيط انسَ هذه الرسالة». بالعكس،
عامل يموت في المنتصف **يدمّر المهمة**.

ومعه السطر **61**: `{ noAck: false }` — الافتراضي `true` يجعل الوسيط ينسى الرسالة
لحظة تسليمها.

والسطر **168** في `rabbitmq.service.ts`: `await channel.prefetch(1)` — رسالة واحدة
غير مؤكَّدة في كل لحظة، وإلا دُفع الطابور كلّه للعامل.

### ⑤ اجعل العامل عملية منفصلة

📄 [`src/worker.ts:41`](../src/worker.ts#L41)

```ts
const app = await NestFactory.createApplicationContext(WorkerModule, { ... });
app.enableShutdownHooks();
```

`createApplicationContext` لا `create()` — لا منفذ يُصغى عليه. والوحدة تحمّل الإعدادات
والوسيط والبريد فقط: **لا HTTP، لا قاعدة بيانات، لا WebSocket**.

**الدرس:** الفصل يعطيك ثلاثة أشياء — إيقافه وحده (وهو ما عرضناه)، وتوسيعه وحده
(شغّل ثلاثة عمّال ويوزّع RabbitMQ بينهم بلا أي تعديل)، وعزل بطء البريد عن خادم الويب.

### الوصفة مختصرة

```
١. أعلن حدثاً عند انتهاء العملية (بعد COMMIT)
٢. ارسم الطوبولوجيا: عمل + إعادة محاولة + ميتة
٣. انشر بـ confirm channel و persistent
٤. استهلك بـ noAck:false و prefetch:1 — وأكّد بعد نجاح العمل
٥. اجعل العامل عملية مستقلّة بـ shutdown hooks
```

---

# القسم الثاني: التحديث اللحظي

## كيف تجرّب بنافذتين بلا فرونت

أعددتُ لك صفحة جاهزة: **`tools/realtime-tester.html`**

**الخطوة ١ — افتحها مرّتين:**

```powershell
start "" "C:\nest projects\scalable-ecommerce-backend\tools\realtime-tester.html"
start "" "C:\nest projects\scalable-ecommerce-backend\tools\realtime-tester.html"
```

ضع النافذتين جنباً إلى جنب.

**الخطوة ٢ — النافذة اليسرى = المسؤول.** اختر «المسؤول» من القائمة، وستتغيّر كلمة
المرور تلقائياً، ثم «اتصل». سترى:

```
متصل — الدور RESPONSIBLE — الغرف: user:3, admins
```

**الخطوة ٣ — النافذة اليمنى = الزبون.** اتركها على «الزبون» واضغط «اتصل»:

```
متصل — الدور CUSTOMER — الغرف: user:2
```

**ما تقوله هنا:** «لاحظوا الغرف. المسؤول في `admins` والزبون ليس فيها. هذا مفروض
على **الخادم** — الزبون لا يستطيع دخولها مهما فعل.»

**الخطوة ٤ — اضغط «أنشئ طلباً» عند الزبون.**

👉 يظهر `order.created` في نافذة **المسؤول** فوراً، **ولا شيء** في نافذة الزبون.

**الخطوة ٥ — اضغط «أكّد آخر طلب» عند المسؤول.**

👉 يظهر `order.status.changed` في نافذة **الزبون** فوراً، فيها `PENDING → CONFIRMED`.

**لم تُحدَّث أي صفحة في أي خطوة.** وهذا نصّ المطلوب.

**الخطوة ٦ (اختياري، قويّ):** اضغط «اشحن آخر طلب» ثم اضغطها مجدّداً — ستحصل على
`409`، لأن `SHIPPED → SHIPPED` انتقال غير مسموح. يُظهر أن آلة الحالات تعمل.

## اختبار الصلاحيات أمام المشرف

في نافذة الزبون افتح أدوات المطوّر ← Console:

```js
// الزبون يحاول دخول غرفة المسؤول
socket.emit('join', 'admins');
// لا شيء يحدث. لا توجد رسالة "join" في الخادم إطلاقاً،
// والغرف تُحدَّد من الدور المقروء من قاعدة البيانات عند الاتصال.
```

وجرّب رمزاً فاسداً:

```js
const bad = io('http://127.0.0.1:3000/realtime', { auth: { token: 'xxx' } });
bad.on('unauthorized', (e) => console.log('رُفض:', e.message));   // jwt malformed
```

## الإثبات الآلي

```powershell
npm run demo:realtime
```

عشرة فحوص تشمل الصلاحيات، وتنتهي بـ `ALL REAL-TIME CHECKS PASSED`.

---

## جولة في الكود — كيف تبني real-time بنفسك

أربع قطع.

### ① البوّابة: صادِق عند الاتصال لا عند كل رسالة

📄 [`src/realtime/realtime.gateway.ts:65`](../src/realtime/realtime.gateway.ts#L65)

```ts
async handleConnection(client) {
  const token = extractToken(client);
  if (!token) return this.reject(client, 'no token supplied');

  const payload = await this.jwt.verifyAsync(token, {
    secret: ..., issuer: ..., audience: ...,    // نفس إعدادات REST بالضبط
  });

  const user = await this.users.findById(Number(payload.sub));   // ← من القاعدة
  if (!user) return this.reject(client, 'the account no longer exists');

  await client.join(userRoom(user.id));                       // غرفته الخاصّة
  if (user.role === UserRole.RESPONSIBLE) await client.join(ADMIN_ROOM);
}
```

**ثلاثة دروس:**

1. **نفس الـ secret والـ issuer والـ audience** — الـ WebSocket يجب ألّا يكون باباً
   أسهل من HTTP.
2. **الدور من قاعدة البيانات لا من الرمز** — مستخدم خُفِّض قبل دقيقة لا يُبقي مقبس
   مسؤول مفتوحاً.
3. **التصريح مرّة واحدة** — الفحص مع كل بثّ يعني قراءة قاعدة بيانات في كل مرّة.

### ② الغرف: العميل لا يختارها

📄 نفس الملف، السطران **101** و**105**

الغرفة سلسلة نصّية يجمع الخادم المقابس تحتها. **لا توجد رسالة `subscribe` في هذا
التصميم إطلاقاً** — وهذا مقصود: ما لا يملك العميل طلبه لا يستطيع إساءة استعماله.

### ③ البثّ: من يستحقّ ماذا

📄 [`realtime.gateway.ts:134`](../src/realtime/realtime.gateway.ts#L134)

```ts
emitOrderCreated(payload)            { this.server.to(ADMIN_ROOM).emit(...); }

emitOrderStatusChanged(userId, p)    { this.server.to(userRoom(userId)).emit(...);
                                       this.server.to(ADMIN_ROOM).emit(...); }
```

الطلب الجديد للمسؤولين فقط. وتغيير الحالة **لصاحبه وللمسؤولين** — ولا أحد غيرهم.

### ④ الجسر: افصل النقل عن النطاق

📄 [`src/realtime/realtime.listener.ts:24`](../src/realtime/realtime.listener.ts#L24)

```ts
@OnEvent(ORDER_CREATED_EVENT)
onOrderCreated(event) { this.gateway.emitOrderCreated({ ... }); }
```

**الدرس:** نفس الحدث الذي يُنتج بريداً يُحدِّث اللوحة، **والمستمعان لا يعرف أحدهما
بالآخر**. البوّابة تتعامل مع المقابس فقط، ووحدة الطلبات لا تستورد أي نقل.

### ملاحظة التوسّع

📄 [`src/realtime/redis-io.adapter.ts`](../src/realtime/redis-io.adapter.ts)

الغرفة تعيش في **ذاكرة العملية**. مع نسختين خلف موزّع حمل، زبون على A ومسؤول على B لا
يرى أحدهما الآخر. محوّل Redis يمرّر كل بثّ عبر pub/sub فتوصّله كل النسخ. مُفعَّل بـ
`WS_REDIS_ADAPTER=true`.

**سؤال شبه مؤكّد من المشرف:** «ماذا لو شغّلت نسختين من الـ API؟» — هذه إجابتك.

### الوصفة مختصرة

```
١. بوّابة تصادق عند الاتصال وتُدخل المقبس غرفه
٢. الغرف من الدور، لا من طلب العميل
٣. ابثّ إلى غرفة لا إلى مقبس
٤. مستمع يجسر الحدث إلى البثّ — لا تنادِ البوّابة من منطق العمل
٥. محوّل Redis إن كان هناك أكثر من نسخة
```

---

## ترتيب العرض المقترح (١٠ دقائق)

| # | ماذا | المدّة |
| --- | --- | --- |
| ١ | أرِ الواجهتين: RabbitMQ وصندوق البريد | ٣٠ ث |
| ٢ | طلب واحد ← بريد في الخلفية، وزمن الاستجابة ١٥٠ms | ١ د |
| ٣ | **أوقف العامل ← ٣ طلبات ← الطابور عند ٣ ← شغّله ← صفر و٣ رسائل** | ٣ د |
| ٤ | عطّل البريد ← شاهد إعادة المحاولة ← الطابور الميت وسبب الفشل | ٣ د |
| ٥ | نافذتان ← طلب يظهر عند المسؤول ← تأكيد يظهر عند الزبون | ٢ د |
| ٦ | أرِ `rooms` واشرح أن الصلاحية على الخادم | ٣٠ ث |

العرضان ٣ و٥ هما ما يُطلب إثباتهما نصّاً. ابدأ بهما إن ضاق الوقت.
