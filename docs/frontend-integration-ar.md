# دليل الفرونت — المتطلّب الرابع (الطوابير والتحديث اللحظي)

**لمن:** مطوّر الواجهة الأمامية الذي ربط المتطلّبات السابقة بالفعل.
**ما الجديد عليك:** تغييران فقط — طلب واحد لم يتغيّر شكله، واتصال WebSocket جديد.
**التاريخ:** ١٨ تشرين الثاني / نوفمبر ٢٠٢٦

---

## ملخّص في دقيقة

| ما الذي تغيّر | ماذا تفعل |
| --- | --- |
| **CORS صار مُفعَّلاً** (لم يكن) | لا شيء — لكن أبلغنا بأصل موقعك ليُضاف إلى القائمة |
| إنشاء الطلب يُرسل بريداً في الخلفية | **لا شيء** — الاستجابة لم تتغيّر ولا تنتظر البريد |
| **WebSocket جديد** للتحديث اللحظي | اتصال واحد بعد تسجيل الدخول + مستمعان |

لا يوجد أي تغيير كاسر في REST. كل ما بنيتَه يعمل كما هو.

---

## ١. CORS — اقرأ هذا أولاً

كان الـ API **يرفض كل نداء من المتصفّح** من أصل مختلف (لا ترويسة
`Access-Control-Allow-Origin` إطلاقاً، وhelmet يضع `Cross-Origin-Resource-Policy:
same-origin`). أُصلح الآن.

في بيئة التطوير: إن لم يُضبط `CORS_ORIGINS` يقبل الخادم **أي أصل**، فيعمل
`localhost:5173` أو أي منفذ عندك مباشرةً.

**عند الرفع على الاستضافة** يجب ضبطه:

```bash
CORS_ORIGINS=https://your-frontend-domain.com,https://www.your-frontend-domain.com
```

أرسل لنا نطاقك ليُضاف. وحين يُضبط تُفعَّل `credentials: true` أيضاً.

> ملاحظة: المصادقة بـ **Bearer token** لا بكوكيز، فلا تحتاج `credentials: 'include'`
> في `fetch`. أرسل الرمز في الترويسة كما تفعل الآن.

---

## ٢. WebSocket — الاتصال

### التثبيت

```bash
npm install socket.io-client
```

> **مهم:** الخادم يستعمل **Socket.IO** لا WebSocket خاماً. عميل `new WebSocket()`
> لن يعمل، لأن Socket.IO يضيف بروتوكول مصافحة وإعادة اتصال فوق WebSocket.

### الاتصال

```js
import { io } from 'socket.io-client';

const socket = io(`${API_BASE_URL}/realtime`, {
  auth: { token: accessToken },     // نفس رمز REST بالضبط
  transports: ['websocket'],
});
```

**نقطة تُربك كثيرين:** `/realtime` **ليس مساراً في الرابط** بل *namespace* منطقي.
مسار الـ HTTP الفعلي يبقى `/socket.io/` دائماً. هذا يهمّ عند إعداد الوسيط (انظر
القسم ٧).

| كيف تمرّر الرمز | مدعوم |
| --- | --- |
| `auth: { token }` | ✅ الموصى به |
| `?token=...` في الرابط | ✅ (إن منعك وسيط من الترويسات) |
| ترويسة `Authorization` | ✅ |

الرمز يُفحص **مرّة واحدة عند الاتصال**. وبعد تجديد الرمز أو تسجيل الخروج **أعد
الاتصال**:

```js
socket.disconnect();
socket.auth = { token: newAccessToken };
socket.connect();
```

### أحداث الاتصال

```js
socket.on('connected', ({ userId, role, rooms }) => {
  // الخادم قبِلك. rooms تخبرك بما ستستقبله:
  //   الزبون  → ['user:2']
  //   المسؤول → ['user:3', 'admins']
});

socket.on('unauthorized', ({ message }) => {
  // رمز مفقود أو منتهٍ أو حساب محذوف — أعد التوجيه لتسجيل الدخول
});

socket.on('disconnect', (reason) => {
  // socket.io يعيد الاتصال تلقائياً إلا إذا كان السبب 'io server disconnect'
});
```

> **لا تعتمد على `socket.on('connect')`** للقول إن المستخدم جاهز. `connect` يعني أن
> النقل قام؛ و`connected` يعني أن الخادم **تحقّق من هويتك وأدخلك غرفك**. استعمل
> الثاني.

---

## ٣. الحدثان اللذان تستقبلهما

### `order.created` — لصفحة المسؤول فقط

يصل **فقط** لمن دوره `RESPONSIBLE`. الزبون لا يستقبله أبداً.

```js
socket.on('order.created', (order) => { /* أضفه أعلى جدول الطلبات */ });
```

```json
{
  "orderId": 8,
  "orderNumber": "ORD-20261118-8AMDHK",
  "userId": 2,
  "customerName": "Maya Demo",
  "totalAmount": 8.9,
  "currency": "USD",
  "itemCount": 1,
  "status": "PENDING",
  "placedAt": "2026-11-18T10:51:05.912Z"
}
```

### `order.status.changed` — لصاحب الطلب وللمسؤول

يصل لصاحب الطلب **وحده** (في غرفته الخاصّة) ولكل المسؤولين.

```js
socket.on('order.status.changed', (update) => { /* حدّث الحالة في مكانها */ });
```

```json
{
  "orderId": 8,
  "orderNumber": "ORD-20261118-8AMDHK",
  "previousStatus": "PENDING",
  "status": "CONFIRMED",
  "changedAt": "2026-11-18T10:51:06.079Z"
}
```

`previousStatus` موجود عمداً: يسمح لك بتحديث الصفّ الصحيح بثقة، وبإظهار انتقال
مرئي مثل «PENDING ← CONFIRMED».

### جدول الحدثين

| الحدث | الزبون | المسؤول | متى يُطلق |
| --- | :---: | :---: | --- |
| `order.created` | ✗ | ✅ | بعد `POST /orders` بنجاح |
| `order.status.changed` | ✅ لطلبه فقط | ✅ | بعد `PATCH /orders/:id/status` |

**الأمان مفروض على الخادم:** الزبون لا يستطيع الاشتراك في قناة المسؤول ولا في طلبات
زبون آخر، مهما فعل في الواجهة. الغرف تُحدَّد من الدور المقروء من قاعدة البيانات.

---

## ٤. نمط التكامل الموصى به

```js
// بعد تسجيل الدخول بنجاح
const socket = io(`${API_BASE_URL}/realtime`, {
  auth: { token }, transports: ['websocket'],
});

// ① حمّل الحالة الأولى عبر REST كالمعتاد
const { data: orders } = await fetchOrders();

// ② ثم دع WebSocket يُبقيها حيّة
socket.on('order.created', (o) => setOrders((prev) => [o, ...prev]));

socket.on('order.status.changed', (u) =>
  setOrders((prev) =>
    prev.map((o) => (o.orderId === u.orderId ? { ...o, status: u.status } : o)),
  ),
);

// ③ نظّف عند مغادرة الصفحة
return () => socket.close();
```

**لا تستبدل REST بـ WebSocket.** الأول يعطيك الحالة الكاملة، والثاني يعطيك
*التغييرات*. لو فتح المستخدم الصفحة بعد ساعة من انقطاع، فالأحداث التي فاتته لا تعود —
لذا حمّل عبر REST أولاً دائماً.

### عند إعادة الاتصال

```js
socket.on('connected', () => { refetchOrders(); });
```

أعد التحميل بعد كل `connected`، لأن أي حدث وقع أثناء الانقطاع لم يصلك.

---

## ٥. المسارات المهمّة وردودها

### تسجيل الدخول

```http
POST /auth/login
Content-Type: application/json

{ "email": "maya.customer@example.com", "password": "..." }
```

```json
{
  "accessToken": "eyJhbGciOi...",
  "tokenType": "Bearer",
  "expiresIn": 900,
  "user": { "id": 2, "name": "Maya Demo", "email": "...", "role": "CUSTOMER" }
}
```

استعمل `accessToken` في REST وفي `auth.token` للـ WebSocket. و`user.role` يحدّد أي
صفحة تعرض.

### إنشاء طلب

```http
POST /orders
Authorization: Bearer <token>
Content-Type: application/json

{ "items": [{ "productId": 7, "quantity": 1 }] }
```

**201** — ويعود **فوراً** (قِسناه: ~145ms). البريد يُرسَل في الخلفية ولا تنتظره.

```json
{
  "id": 8,
  "orderNumber": "ORD-20261118-8AMDHK",
  "inventoryReservationId": "fc63835f-...",
  "userId": 2,
  "status": "PENDING",
  "totalAmount": 8.9,
  "items": [
    { "id": 8, "productId": 7, "productName": "A5 Hardcover Notebook",
      "quantity": 1, "unitPrice": 8.9, "lineTotal": 8.9 }
  ],
  "createdAt": "2026-11-18T10:51:05.912Z",
  "updatedAt": "2026-11-18T10:51:05.912Z"
}
```

**حالات الفشل** — كلها بنفس الشكل الموحّد:

| الرمز | المعنى | ماذا تعرض |
| --- | --- | --- |
| **409** | مخزون غير كافٍ | الحقل `shortages` يسمّي كل صنف ناقص |
| **503** | المستودع متوقّف أو بطيء | «لم يُنشَأ طلبك، حاول بعد قليل» |
| **404** | منتج غير موجود | — |
| **400** | مدخلات غير صالحة | — |

مثال **409** — استعمل `shortages` لتعليم الأصناف في السلّة:

```json
{
  "statusCode": 409,
  "error": "Conflict",
  "message": "Some items are no longer available in the requested quantity",
  "shortages": [{ "productId": 2, "requested": 499, "available": 498 }],
  "path": "/orders",
  "timestamp": "2026-11-18T..."
}
```

### تغيير الحالة (مسؤول فقط)

```http
PATCH /orders/:id/status
Authorization: Bearer <token>
Content-Type: application/json

{ "status": "CONFIRMED" }
```

**200** ويعود الطلب كاملاً. وفي اللحظة نفسها يصل `order.status.changed` إلى صاحب
الطلب وإلى كل المسؤولين.

الانتقالات المسموحة (أي غيرها **409**):

```
PENDING ──▶ CONFIRMED ──▶ SHIPPED ──▶ DELIVERED
   │             │
   └─────────────┴──────▶ CANCELLED
```

`DELIVERED` و`CANCELLED` نهائيتان. **عطّل الأزرار غير المسموحة** بدل انتظار 409.

### قائمة الطلبات

```http
GET /orders?page=1&limit=20&status=PENDING
Authorization: Bearer <token>
```

الزبون يرى **طلباته فقط** تلقائياً. والمسؤول يرى الكل ويستطيع التصفية بـ `userId`.
الردّ `{ data: [...], meta: { page, limit, total, totalPages, hasNextPage, hasPreviousPage } }`.

### المنتجات مع الكمية

```http
GET /products/:id
GET /products?page=1&limit=20&categoryId=2
```

كل منتج يحمل `availableQuantity` من خدمة المستودع. وقد تكون `null` إن تعذّر الوصول
إلى المستودع — **اعرض «غير متاح» لا «0»**، فالفرق جوهري.

---

## ٦. جرّبه قبل أن تربط

في المستودع ملف جاهز: **`tools/realtime-tester.html`**

افتحه في نافذتين — واحدة بحساب الزبون وأخرى بالمسؤول — واضغط «أنشئ طلباً» عند
الزبون. سترى الطلب يظهر عند المسؤول فوراً. شفرته هي **بالضبط** ما تحتاجه في الفرونت،
بين تعليقَي `──` في آخر الملف.

---

## ٧. الرفع على الاستضافة — نقطتان تُفشلان الربط

### أ. الوسيط يجب أن يسمح بترقية الاتصال

مسار Socket.IO هو **`/socket.io/`** لا `/realtime`:

```nginx
location /socket.io/ {
  proxy_pass http://api:3000;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
  proxy_read_timeout 3600s;     # وإلا قُطع الاتصال كل دقيقة
}
```

بدون `Upgrade` و`Connection` **لن يعمل WebSocket إطلاقاً** وسيتراجع العميل إلى
polling أو يفشل.

### ب. HTTPS يعني WSS

إن كان الموقع على `https://` فالمتصفّح **يرفض** الاتصال بـ `ws://`. مرّر عنواناً
بـ `https://` إلى `io()` وسيختار `wss://` تلقائياً.

### ج. أرسل لنا أصل موقعك

ليُضاف إلى `CORS_ORIGINS`، وإلا رفض المتصفّح كل نداء.

---

## ٨. أخطاء شائعة وتشخيصها

| العَرَض | السبب الأرجح |
| --- | --- |
| `connect_error: xhr poll error` | CORS، أو الـ API غير شغّال، أو الرابط خاطئ |
| يصل `unauthorized` فوراً | الرمز منتهٍ أو غير مُمرَّر في `auth.token` |
| يتصل ثم ينقطع كل دقيقة | `proxy_read_timeout` قصير في nginx |
| المسؤول لا يرى الطلبات | الحساب دوره `CUSTOMER` — تحقّق من `rooms` في `connected` |
| لا يصل شيء لكن الاتصال قائم | تستمع لاسم حدث خاطئ؛ الأسماء `order.created` و`order.status.changed` |
| `Mixed Content` في الكونسول | موقع https يحاول `ws://` |

للتشخيص السريع:

```js
socket.onAny((event, payload) => console.log('WS', event, payload));
```

---

## ٩. ما لا تحتاج فعله

- **لا تنتظر البريد.** يُرسَل في عملية منفصلة؛ `POST /orders` لا يتأثّر به إطلاقاً.
- **لا تستطلع الخادم (polling).** أزل أي `setInterval` يعيد جلب الطلبات.
- **لا تحاول الاشتراك في غرفة.** الخادم يُدخلك غرفك عند الاتصال؛ لا توجد رسالة
  `subscribe` ولن تنفع.
