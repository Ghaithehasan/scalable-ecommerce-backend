# المتطلّب الرابع — الطوابير والعمل في الخلفية، والتحديث اللحظي

**التاريخ:** ١٧ تشرين الثاني / نوفمبر ٢٠٢٦
**القسم الأول:** RabbitMQ + عامل يرسل بريد تأكيد الطلب، بلا ضياع رسائل
**القسم الثاني:** Socket.IO — الطلب الجديد يظهر عند المسؤول، وتغيير الحالة يظهر عند الزبون، بلا تحديث صفحة

> كُتب هذا الملف لتفهم **لماذا** كل قطعة موجودة، لا ماذا تفعل فقط. إن كنتَ طبّقت
> المفهومين في Laravel من قبل، فالفروق الجوهرية مع NestJS مُعلَّمة بـ **⚡**.

---

## ١. الصورة الكاملة

```
                    ┌──────────────────────────────────────────────┐
   الزبون ──POST───▶│  API  (node dist/main)                       │
   /orders          │                                              │
                    │  1. يحجز المخزون عبر gRPC                    │
                    │  2. يكتب الطلب في المعاملة                   │
                    │  3. COMMIT                                   │
                    │  4. events.emit('order.created')  ◀── حدث    │
                    └───────┬──────────────────────┬───────────────┘
                            │                      │
         ◀── 201 فوراً ─────┘                      │  مستمعان، لا يعرف
                                                   │  أحدهما بالآخر
                        ┌──────────────────────────┴───────────┐
                        │                                      │
            ┌───────────▼─────────────┐          ┌─────────────▼────────────┐
            │ OrderEmailPublisher     │          │ RealtimeListener         │
            │ ينشر في RabbitMQ        │          │ يبثّ عبر Socket.IO        │
            └───────────┬─────────────┘          └─────────────┬────────────┘
                        │                                      │
                        ▼                                      ▼
            ┌───────────────────────┐            ┌──────────────────────────┐
            │  RabbitMQ             │            │  غرفة "admins"           │
            │  orders.email (durable)│           │  لوحة المسؤول تتحدّث      │
            └───────────┬───────────┘            └──────────────────────────┘
                        │
                        ▼
            ┌───────────────────────┐
            │ Worker                │   عملية منفصلة: node dist/worker
            │ (node dist/worker)    │
            │  يرسل البريد ثم ack   │
            └───────────┬───────────┘
                        ▼
                    SMTP → بريد حقيقي
```

**المبدأ الحاكم:** الزبون يتلقّى `201` بعد الخطوة ٣ مباشرةً. إرسال البريد يحدث **بعد**
ذلك، في عملية أخرى، ولا ينتظره أحد. قِستُها فعلياً: **145 مللي ثانية** لزمن استجابة
`POST /orders`.

---

## ٢. القسم الأول: الطابور والعامل

### ٢.١ لماذا الحدث في المنتصف؟

`OrdersService` **لا يعرف** أن هناك بريداً ولا WebSocket. يُعلن ما حدث فقط:

```ts
// src/orders/orders.service.ts
const order = await this.loadOrFail(orderId);
this.events.emit(ORDER_CREATED_EVENT, this.toOrderCreatedEvent(order, currentUser));
return order;
```

والمستمعون يقرّرون ماذا يعني ذلك. فائدة عملية: إضافة رسالة SMS لاحقاً = ملف مستمع جديد،
**وصفر تعديل** على كود الطلبات.

> **⚡ مقابل Laravel:** هذا هو `event(new OrderCreated($order))` مع `Listeners`. الفرق أن
> `EventEmitter2` في NestJS **داخل العملية فقط** (in-process)، تماماً مثل أحداث Laravel
> المتزامنة. الانتقال إلى طابور حقيقي يحدث في المستمع، لا في الحدث.

### ٢.٢ الطوبولوجيا — هنا يُحسم «لا تضيع أي رسالة»

الملف: [`src/messaging/topology.ts`](../src/messaging/topology.ts)

```
                     publish (persistent + confirmed)
                                  │
                                  ▼
                   ┌──────────────────────────┐
                   │  orders.events           │  exchange دائم (direct)
                   └────────────┬─────────────┘
                                │ routing key: order.created
                                ▼
                   ┌──────────────────────────┐
                   │  orders.email            │  طابور دائم ← العامل يستهلكه
                   └────────────┬─────────────┘
                     نجح │             │ فشل
                         ▼             ▼
                       ack      المحاولات < 5 ؟
                                  │         │
                             نعم  │         │ لا
                                  ▼         ▼
                   ┌──────────────────┐  ┌──────────────────┐
                   │ orders.email.    │  │ orders.email.dlq │
                   │ retry            │  │ ينتظر إنساناً     │
                   │ TTL 10s ثم يعود  │  └──────────────────┘
                   └──────────────────┘
```

### ٢.٣ الضمانات الأربعة — وما يحقّق كلاً منها

| ما الذي قد يتعطّل؟ | ما يحمينا | أين في الكود |
| --- | --- | --- |
| **RabbitMQ يُعاد تشغيله** | exchange دائم + طابور دائم + رسائل `persistent` | `assertTopology()` و `publishPersistent()` |
| **النشر لا يصل للوسيط** | **publisher confirms** | `createConfirmChannel()` |
| **العامل يُوقَف أو ينهار** | **ack يدوي بعد الإرسال** | `{ noAck: false }` ثم `channel.ack` |
| **المهمة تفشل دائماً** | محاولات محدودة بتأخير، ثم DLQ | `scheduleRetryOrPark()` |

#### أ. publisher confirms — لماذا لا يكفي `publish`؟

```ts
// src/messaging/rabbitmq.service.ts
this.publishChannel = await this.connection.createConfirmChannel();
```

على قناة عادية، `channel.publish()` **يكتب في مخزن المقبس ويعيد `true` فوراً**. لو مات
الوسيط بعد مللي ثانية، ضاعت المهمة و**التطبيق لا يعلم**. القناة المؤكِّدة تجعل الوسيط
يردّ على كل رسالة، وننتظر ذلك الردّ:

```ts
channel.publish(exchange, routingKey, body,
  { persistent: true, ... },
  (error) => (error ? reject(error) : resolve()),   // ← ننتظر تأكيد الوسيط
);
```

`persistent: true` تكتب الرسالة على القرص. ومعها الطابور الدائم، يصبح إعادة تشغيل
RabbitMQ غير مؤثّر.

> **⚡ مقابل Laravel:** في Laravel يكفي `OrderMail::dispatch()` لأن الطابور يكتب في قاعدة
> البيانات أو Redis بشكل متزامن. مع RabbitMQ الشبكة في المنتصف، فالتأكيد ليس ترفاً.

#### ب. ترتيب العمليات في العامل — أهم سطرين في المتطلّب كلّه

```ts
// src/jobs/order-email.consumer.ts
const messageId = await this.mail.send({ ... });   // ① أرسل البريد
channel.ack(message);                               // ② ثم فقط أكّد
```

`ack` تعني «أيها الوسيط، انسَ هذه الرسالة». لو أكّدنا أولاً وأرسلنا ثانياً، لكان العامل
الذي يموت في المنتصف **يدمّر المهمة**. بالترتيب الصحيح، الوسيط ما زال يحتفظ بها: فور
انقطاع الاتصال تعود الرسالة متاحة ويلتقطها عامل آخر — أو العامل نفسه بعد إعادة تشغيله.

ويكمّلها:

```ts
await channel.prefetch(1);   // رسالة واحدة غير مؤكَّدة في كل لحظة
```

بدونها يدفع الوسيط الطابور كلّه إلى العامل، فإيقافه في المنتصف يعني إعادة تسليم عشرات
الرسائل دفعةً واحدة.

#### ج. إعادة المحاولة بتأخير — بلا إضافات

لاحظ أننا **لا نستعمل `nack(requeue: true)`**. سببه أن إعادة الإدراج الفورية تُعيد الرسالة
في نفس اللحظة، فتدور بأقصى سرعة على خادم بريد على الأرجح ما زال معطّلاً. بدل ذلك:

```ts
channel.sendToQueue(ORDER_EMAIL_RETRY_QUEUE, message.content, {
  persistent: true,
  headers: { ...message.properties.headers, [ATTEMPT_HEADER]: nextAttempt },
});
channel.ack(message);
```

وطابور `orders.email.retry` معرَّف هكذا:

```ts
await channel.assertQueue(ORDER_EMAIL_RETRY_QUEUE, {
  durable: true,
  messageTtl: RETRY_DELAY_MS,              // تعيش 10 ثوانٍ
  deadLetterExchange: ORDERS_RETRY_EXCHANGE,  // ثم تموت إلى هنا
  deadLetterRoutingKey: 'order.created',      // وهذا يعيدها إلى طابور العمل
});
```

**لا شيء يستهلك طابور إعادة المحاولة.** انتهاء الـ TTL هو ما يحرّك الرسالة. هذه هي الحيلة
القياسية للحصول على تأخير في RabbitMQ بلا إضافة `delayed-message-exchange`.

> **⚡ مقابل Laravel:** هذا مكافئ `$this->release(10)` مع `$tries = 5`. في RabbitMQ لا
> يوجد `release` مؤجَّل أصيل، فنبنيه من TTL + Dead Letter Exchange.

وعدّاد المحاولات في ترويسة خاصّة `x-attempt` لا في `x-death` التي يولّدها RabbitMQ — لأن
`x-death` تعدّ مرات الـ dead-lettering لا محاولات العمل، ويسهل إساءة قراءتها.

#### د. طابور الرسائل الميتة

بعد ٥ محاولات تُنقل الرسالة إلى `orders.email.dlq` **مع سبب الفشل**:

```ts
channel.sendToQueue(ORDER_EMAIL_DLQ, message.content, {
  persistent: true,
  headers: { ...headers, [ATTEMPT_HEADER]: nextAttempt,
             'x-last-error': reason, 'x-failed-at': new Date().toISOString() },
});
```

فائدته أن رسالة مسمومة واحدة **لا تعطّل بقية الطابور**، ويبقى سببها موثّقاً لإنسان يفحصه.

### ٢.٥ لماذا العامل عملية منفصلة؟

[`src/worker.ts`](../src/worker.ts) نقطة دخول ثانية، لا خيط داخل الـ API:

```ts
const app = await NestFactory.createApplicationContext(WorkerModule, { ... });
app.enableShutdownHooks();
```

ثلاثة أسباب:

1. **يمكن إيقافه وتشغيله وحده** — وهو نصّ ما يطلب المتطلّب إثباته.
2. **يمكن توسيعه وحده** — شغّل ثلاثة عمّال، ويوزّع RabbitMQ الطابور بينهم بلا أي تعديل
   على الـ API.
3. **خادم بريد بطيء لا يستهلك حلقة أحداث خادم الويب.**

و`createApplicationContext` لا `create()`: لا يوجد منفذ يُصغى عليه. والوحدة تحمّل ما
تحتاجه فقط — الإعدادات والوسيط والبريد. **لا HTTP، لا قاعدة بيانات، لا WebSocket.**

و`enableShutdownHooks()` ضرورية: بدونها يقتل `SIGTERM` العملية فوراً ورسالة قيد المعالجة
لا تُؤكَّد أبداً. معها يُلغى الاستهلاك وتُغلق القناة، فيُعيد RabbitMQ الرسالة للعامل التالي.

### ٢.٦ البريد

[`src/mail/mail.service.ts`](../src/mail/mail.service.ts) — **SMTP عبر nodemailer** لا SDK
مزوّد بعينه. السبب أن Mailtrap و Gmail و Brevo و Resend و SendGrid كلّها تتكلّم SMTP، فتبديل
المزوّد **تغيير متغيّرات بيئة لا تغيير كود**. ولا يظهر أي سرّ في الملف:

```ts
auth: user && pass ? { user, pass } : undefined,
secure: port === 465,   // 465 ضمني، و 587/2525 يبدآن عادياً ثم يترقّيان بـ STARTTLS
```

والقالب [`order-confirmation.template.ts`](../src/mail/order-confirmation.template.ts) دالّة
عادية تُنتج نسخة نصّية وأخرى HTML — لأن عميل بريد لا يعرض HTML يجب أن يرى شيئاً مقروءاً.

---

## ٣. القسم الثاني: التحديث اللحظي

### ٣.١ لماذا Socket.IO؟

الشرائح تقول «لا تكتبوا خادم WebSocket من الصفر، استعملوا Reverb أو Soketi أو متوافقاً مع
Pusher». تلك أدوات **نظام Laravel**. وفي NestJS فإن `@nestjs/websockets` + Socket.IO **هو**
الخادم الجاهز المكافئ: لم نكتب بروتوكولاً ولا مصافحة ولا إعادة اتصال — كلّها من المكتبة.

وSocket.IO يضيف فوق WebSocket الخام: إعادة اتصال تلقائية، نبضات حياة، غرف، وارتداد إلى
long-polling خلف وسيط لا يدعم الترقية.

### ٣.٢ القناتان والتصريح بالدخول

الملف: [`src/realtime/realtime.gateway.ts`](../src/realtime/realtime.gateway.ts)

| الغرفة | من يدخلها | ماذا يصلها |
| --- | --- | --- |
| `user:{id}` | صاحب الحساب وحده | `order.status.changed` لطلباته |
| `admins` | `RESPONSIBLE` فقط | `order.created` و `order.status.changed` لكل الطلبات |

**الغرفة ليست شيئاً يطلبه العميل.** هي سلسلة نصّية يجمع الخادم المقابس تحتها، والعميل
يدخلها فقط إن اجتاز الفحص:

```ts
async handleConnection(client) {
  const token = extractToken(client);
  if (!token) return this.reject(client, 'no token supplied');

  const payload = await this.jwt.verifyAsync(token, {
    secret: ..., issuer: ..., audience: ...,   // نفس إعدادات REST بالضبط
  });
  if (payload.tokenUse !== 'access') return this.reject(client, 'not an access token');

  const user = await this.users.findById(Number(payload.sub));   // ← من القاعدة
  if (!user) return this.reject(client, 'the account no longer exists');

  await client.join(userRoom(user.id));                       // غرفته الخاصّة
  if (user.role === UserRole.RESPONSIBLE)
    await client.join(ADMIN_ROOM);                            // ولوحة المسؤول
}
```

ثلاث نقاط تستحقّ الشرح للمعيد:

1. **نفس الـ secret والـ issuer والـ audience** المستعملة في REST. الـ WebSocket **يجب
   ألّا يكون باباً أسهل** إلى النظام من HTTP.
2. **الدور يُقرأ من قاعدة البيانات لا من الرمز.** مستخدم خُفِّضت صلاحيته قبل دقيقة لا
   يستطيع إبقاء مقبس مسؤول مفتوحاً.
3. **التصريح يحدث مرّة واحدة عند الاتصال**، لا مع كل رسالة. الفحص مع كل بثّ يعني قراءة
   قاعدة بيانات في كل مرّة؛ والفحص على العميل يعني لا فحص إطلاقاً.

> **⚡ مقابل Laravel:** هذا هو `routes/channels.php` و`Broadcast::channel('orders.{id}',
> fn($user, $id) => ...)`. الفرق أن Laravel يفحص عند **الاشتراك في القناة**، بينما هنا
> نفحص عند **الاتصال** ونُدخل المقبس غرفه مباشرةً — نتيجة واحدة بخطوة أقل.

### ٣.٣ الحلقة الكاملة

```
متصفّح الزبون ──POST /orders──▶ API ──emit──▶ RealtimeListener ──▶ غرفة admins
                                                                        │
                                                      متصفّح المسؤول يُحدَّث فوراً
                                                                        │
متصفّح المسؤول ──PATCH /orders/:id/status──▶ API ──emit──▶ غرفة user:2 ─┘
                                                                        │
                                                       متصفّح الزبون يُحدَّث فوراً
```

### ٣.٤ التوسّع عبر Redis

[`src/realtime/redis-io.adapter.ts`](../src/realtime/redis-io.adapter.ts)

الغرفة تعيش في **ذاكرة العملية** التي تملك المقبس. مع نسختين خلف موزّع حمل، زبون متصل
بالنسخة A ومسؤول متصل بالنسخة B **لا يرى أحدهما الآخر**: حين تبثّ B الحدث، زبون A لا يسمعه
أبداً.

محوّل Redis يحلّ هذا بتمرير كل بثّ عبر Redis pub/sub فتوصّله كل النسخ. والمشروع يشغّل
Redis أصلاً لذاكرة المنتجات، فالتكلفة صفر:

```ts
const pubClient = new Redis(this.redisUrl, { lazyConnect: true });
const subClient = pubClient.duplicate();   // ← اتصالان، لأن المشترك لا ينفّذ أوامر عادية
this.adapterConstructor = createAdapter(pubClient, subClient);
```

وهو **اختياري** (`WS_REDIS_ADAPTER=true`): مع نسخة واحدة المحوّل الافتراضي أصحّ وأسرع.

> **⚡ مقابل Laravel:** مكافئ تشغيل Reverb خلف Redis، أو استعمال Pusher الذي يتكفّل بهذا
> نيابةً عنك.

---

## ٤. الملفات المُضافة

```
src/messaging/topology.ts              ← اقرأه أولاً: كل قرارات عدم الضياع
src/messaging/rabbitmq.service.ts      الاتصال، التأكيدات، إعلان الطوبولوجيا
src/messaging/rabbitmq.module.ts
src/mail/mail.service.ts               SMTP عبر nodemailer
src/mail/order-confirmation.template.ts  نصّ + HTML
src/mail/mail.module.ts
src/orders/events/order-events.ts      أنواع الأحداث وأسماؤها
src/jobs/order-email.publisher.ts      حدث ← مهمة في الطابور
src/jobs/order-email.consumer.ts       ★ العامل: أرسل ثم أكّد، أعد المحاولة، ثم DLQ
src/jobs/jobs.module.ts
src/realtime/realtime.gateway.ts       ★ المصادقة والغرف والبثّ
src/realtime/realtime.listener.ts      حدث ← بثّ
src/realtime/redis-io.adapter.ts       مشاركة الغرف بين النسخ
src/realtime/realtime.module.ts
src/worker.ts                          ★ نقطة دخول العامل المنفصلة
scripts/realtime-demo.cjs              إثبات آلي للقسم الثاني
```

**معدَّلة:** `src/orders/orders.service.ts` (إطلاق حدثين) · `src/app.module.ts` (تسجيل
الوحدات) · `src/main.ts` (محوّل Redis) · `docker-compose.yml` (RabbitMQ + Mailpit) ·
`.env.example` · `package.json` · `test/orders.e2e-spec.ts`.

النجوم ★ على الثلاثة التي تستحقّ فتحها أمام المعيد.

---

## ٥. التشغيل

```bash
# البنية التحتية
docker compose up -d rabbitmq mailpit

# نافذة ١: الـ API
npm run build && node dist/main

# نافذة ٢: العامل
npm run worker
```

| الواجهة | العنوان | الدخول |
| --- | --- | --- |
| **RabbitMQ** | http://localhost:15672 | `guest` / `guest` |
| **صندوق البريد** | http://localhost:8025 | — |

هاتان الواجهتان هما ما تعرضه للمشرف.

---

## ٦. الإثبات — مخرجات فعلية

### ٦.١ البريد يُرسَل في الخلفية

```
POST /orders  →  HTTP:201   زمن الاستجابة: 0.145878s     ← لم ينتظر البريد
صندوق Mailpit →  maya.customer@example.com | Your order ORD-20261117-8AJAVX is confirmed
```

### ٦.٢ إيقاف العامل ثم تشغيله لا يضيّع أي بريد

```
>>> إيقاف العامل <<<
ثلاثة طلبات →  HTTP:201 ، HTTP:201 ، HTTP:201

حالة الطابور والعامل متوقّف:
  orders.email   ready=3   consumers=0   durable=true
  صندوق البريد:  1 رسالة  (لم يتغيّر)

>>> تشغيل العامل <<<
  orders.email   ready=0   consumers=1
  صندوق البريد:  4 رسائل

Sent confirmation for order ORD-20261117-3VP8BB ... (attempt 1
Sent confirmation for order ORD-20261117-AFSX8Q ... (attempt 1
Sent confirmation for order ORD-20261117-7MG6KW ... (attempt 1
```

**ثلاث رسائل بقيت في طابور دائم بلا مستهلك، ووصلت كلّها فور عودة العامل.**

### ٦.٣ إعادة المحاولة ثم DLQ

أوقفتُ خادم البريد ثم أنشأتُ طلباً:

```
attempt 1 failed (connect ECONNREFUSED 127.0.0.1:1025)
attempt 2 failed (connect ECONNREFUSED 127.0.0.1:1025)
attempt 3 failed (connect ECONNREFUSED 127.0.0.1:1025)
attempt 4 failed (connect ECONNREFUSED 127.0.0.1:1025)
giving up after 5 attempts; moving to orders.email.dlq

  orders.email       ready=0
  orders.email.dlq   ready=1
  orders.email.retry ready=1
```

وفحص رسالة الـ DLQ يُظهر كل ما يحتاجه إنسان:

```
x-attempt    : 5
آخر خطأ      : connect ECONNREFUSED 127.0.0.1:1025
فشل في       : 2026-11-17T10:47:22.410Z
الطلب        : ORD-20261117-EDKP3J -> maya.customer@example.com
```

وبعد إعادة تشغيل خادم البريد، **فرغ طابور إعادة المحاولة من تلقاء نفسه** ووصل بريده.

### ٦.٤ التحديث اللحظي

```
=== 1. authentication on the socket ===
  PASS  a socket with no token is refused -> no token supplied
  PASS  a socket with an invalid token is refused -> jwt malformed
  PASS  the customer joins only their own room -> user:2
  PASS  the admin joins the dashboard room as well -> user:3, admins

=== 2. a new order appears on the dashboard, with no refresh ===
  PASS  the order was accepted -> 201
  PASS  the admin received order.created -> {"orderId":8,"orderNumber":"ORD-...","userId":2,...}
  PASS  the customer did NOT receive the dashboard feed

=== 3. a status change reaches the order owner, with no refresh ===
  PASS  the admin changed the status -> 200
  PASS  the customer received order.status.changed
        -> {"previousStatus":"PENDING","status":"CONFIRMED",...}

================  ALL REAL-TIME CHECKS PASSED  ================
```

### ٦.٥ البناء والاختبارات

```
npm run build       exit=0
npm run lint        exit=0
npm test            1 passed
npm run test:e2e    102 passed, 5 suites      ← لا إخفاق واحد
```

---

## ٧. للفرونت: كيف يتصل

```bash
npm install socket.io-client
```

```js
import { io } from 'socket.io-client';

const socket = io('https://your-api-host/realtime', {
  auth: { token: accessToken },       // نفس رمز REST
  transports: ['websocket'],
});

socket.on('connected', ({ userId, role, rooms }) => {
  // rooms = ['user:2']  أو  ['user:3', 'admins']
});

socket.on('unauthorized', ({ message }) => { /* أعد التوجيه لتسجيل الدخول */ });

// صفحة المسؤول
socket.on('order.created', (order) => {
  // { orderId, orderNumber, userId, customerName, totalAmount, currency,
  //   itemCount, status: 'PENDING', placedAt }
});

// صفحة الزبون وصفحة المسؤول معاً
socket.on('order.status.changed', (update) => {
  // { orderId, orderNumber, previousStatus, status, changedAt }
});
```

**ملاحظة مهمّة للنشر:** المسار هو `/realtime` (namespace). وعلى الاستضافة يجب أن يسمح
الوسيط (nginx أو ما شابه) بترقية الاتصال:

```nginx
location /socket.io/ {
  proxy_pass http://api:3000;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
}
```

---

## ٨. متغيّرات البيئة

```bash
RABBITMQ_URL=amqp://guest:guest@127.0.0.1:5672

# أي مزوّد SMTP. لـ Mailtrap:
MAIL_HOST=sandbox.smtp.mailtrap.io
MAIL_PORT=2525
MAIL_USER=<من إعدادات صندوق Mailtrap>
MAIL_PASSWORD=<من إعدادات صندوق Mailtrap>
MAIL_FROM="Scalable Store <no-reply@scalable-store.test>"

WS_REDIS_ADAPTER=true      # مع أكثر من نسخة من الـ API
```

**لا سرّ واحد في الكود.** التجريب المحلّي يستعمل Mailpit على المنفذ 1025 بلا بيانات دخول.

---

## ٩. حدود التصميم — اذكرها قبل أن يسألك المعيد

**١. فجوة بين COMMIT والنشر.** ننشر إلى RabbitMQ **بعد** تثبيت الطلب. لو انهارت عملية
الـ API في تلك الأجزاء من الثانية، يبقى الطلب ولا يُرسَل بريده. المتطلّب يطلب عدم الضياع
عند تعطّل **الطابور**، وهذا محقَّق بالكامل؛ أما انهيار الناشر نفسه فيحتاج نمط
**Transactional Outbox**: يُكتب الحدث في جدول ضمن نفس معاملة الطلب، ويقرؤه ناقل ينشره
ويعلّمه مُرسَلاً. لم أنفّذه لأنه خارج نصّ المطلوب، وهو أصدق نقد للتصميم.

**٢. الرسائل في الـ DLQ لا تُعاد تلقائياً.** هذا مقصود: مهمة فشلت خمس مرّات تحتاج قراراً
بشرياً. إعادتها من واجهة RabbitMQ: `Get messages` ثم `Requeue`.

**٣. لا توجد idempotency على إرسال البريد.** لو مات العامل **بعد** إرسال البريد وقبل الـ
`ack` مباشرةً، تُعاد الرسالة ويصل بريد مكرّر. هذه مقايضة واعية: المقايضة البديلة
(`ack` أولاً) تعني **فقدان** بريد، وبريد مكرّر أهون من بريد ضائع. المعالجة الكاملة تحتاج
جدول `sent_emails` بمفتاح فريد على `orderId`.

**٤. المقابس لا تُعاد مصادقتها.** الرمز يُفحص عند الاتصال فقط. مقبس بقي مفتوحاً ساعة يبقى
مقبولاً رغم انتهاء صلاحية رمزه. الحلّ المعتاد: فحص دوري يغلق المقابس التي انتهت رموزها.
