# AegisBrowse

**[English](README.md)** · **[العربية](README.ar.md)**

بيئة تشغيل محلية للذكاء الاصطناعي فوق متصفح **Chrome / Edge / Chromium** المثبّت على جهازك. تجمع بين أتمتة الحسابات اليومية بأمان، وإعادة التشغيل بدون استدعاءات LLM، ومختبر متكامل لفحص الأخطاء والتصميم ودعم RTL عبر خادم **MCP** و**CLI** موحّد.

## أبرز المكونات

- **جدار صلاحيات خارج الـ LLM (`src/policy.mjs`)**: قواعد صلاحيات لكل موقع (`config/policies.json`) تسمح بالقراءة والمسودات، وتحظر المواقع الحساسة (البنوك وإعدادات الأمان)، وتقيّد الإرسال والنشر والحذف برموز موافقة بشرية `apr_...` صالحة لمرة واحدة (5 دقائق). إصدار هذه الرموز غير متاح عبر MCP.
- **عزل مستويَين وإغلاق آمن للجلسات**: `ops` (`127.0.0.1:9242` — `browser-profile/`) للحسابات المسجّل دخولها مع اكتشاف تلقائي لـ IPv4/IPv6 وإغلاق نظيف (`stop ops` / `Stop-Browser.bat`) لحفظ `IndexedDB` والكوكيز، و`dev` (`127.0.0.1:9223` — `dev-profile/`) معزول ونظيف لفحص `localhost` وبيئات التجربة.
- **اتصال CDP دائم وسياسة `ui_navigate` محافظة**: إعادة استخدام الاتصال لتسريع الاستجابات وتشغيل `readAll` بالتوازي، مع السماح بالتنقل الآمن فقط (الفلاتر/التمرير/فتح محادثة) وبقاء الإرسال والنشر وأي زر مجهول مقفلاً بموافقة بشرية (`apr_...`).
- **ملخص واتساب الشامل وتفريغ صوتيات الدارجة (`src/voice.mjs` و`scripts/transcribe-audio.py`)**: أداة `whatsapp_brief` تجمع في استدعاء واحد النصوص + تفريغ الصوتيات بالتوازي مع كاش منقّى (`gemini-3.5-flash-lite` مع إعادة المحاولة عند `503`/`429` عند ضبط `GEMINI_API_KEY`، أو `faster-whisper` محلياً) + حفظ الصور بدقتها الكاملة.
- **إدراك دلالي مضاد للحقن (`src/perception.mjs`)**: شجرة مراجع مرقّمة (`[e1]`، `[e2]`) تتجاوز `Shadow DOM` و`iframes`، تُزيل العناصر المخفية، ترصد أنماط `Prompt Injection` (عربي/إنجليزي)، وتدعم `--delta` لإرجاع الفروقات فقط.
- **تسليم ذكي للإنسان (`src/browser-env.mjs`)**: يرصد شاشات `2FA` و`CAPTCHA` و`checkpoint` ويوقف الوكيل تلقائياً لتكملها يدوياً دون محاولة تجاوزها.
- **إعادة التشغيل بـ 0 توكن (`src/replay.mjs`)**: يشغّل مهارات JSON محفوظة محلياً بمراسي بديلة (`selector` ← `role+name` ← `ariaLabel` ← `placeholder` ← `text`)، وعند تعذّر إيجاد عنصر يتوقف ويرجع تقرير `needs_llm_heal` للخطوة المتعطلة فقط.
- **مختبر المطورين (`src/dev-lab.mjs`) والمقارنة البصرية (`src/visual-diff.mjs`)**: يلتقط أخطاء `Console`/`pageerror`، وطلبات الشبكة الفاشلة/البطيئة بعد التنقية، ومؤشرات الأداء (`TTFB`, `FCP`, `LCP`, `CLS`)، و3 مقاسات شاشة، وفحص `overflow` والتباين والوصول وRTL العربي، ومقارنة بكسل-ببكسل دون تبعيات إضافية.
- **لوحة تحكم محلية (`src/dashboard.mjs`)**: واجهة ثنائية اللغة (AR/EN) بوضعَين (فاتح/داكن) مقفلة على `127.0.0.1:9330` مع حماية CSRF و`Host`/`Origin` ومنع Path Traversal.

## التشغيل السريع

```bash
npm install
npm test

# طباعة إعدادات MCP بمسار المشروع الفعلي على جهازك
node src/cli.mjs init

# تشغيل المتصفحين ولوحة التحكم (يعمل على Windows وmacOS وLinux)
node src/cli.mjs start ops        # أو Start-Browser.bat على Windows
node src/cli.mjs stop ops         # أو Stop-Browser.bat لإغلاق نظيف يحفظ الجلسات
node src/cli.mjs start dev        # أو Start-Dev-Browser.bat على Windows
node src/cli.mjs dashboard        # أو Start-Dashboard.bat -> http://127.0.0.1:9330
```

سجّل دخولك يدوياً مرة واحدة في نافذة `ops` (Gmail، WhatsApp Web، Facebook، Meta Business Suite، YouTube Studio). تبقى الكوكيز داخل `browser-profile/` على جهازك فقط.

## الأوامر اليومية

```bash
node src/cli.mjs status
node src/cli.mjs summary
node src/cli.mjs read whatsapp
node src/cli.mjs whatsapp-unread
node src/cli.mjs whatsapp-brief "<الاسم>" --scroll-up 1
node src/cli.mjs whatsapp-search "<كلمة>"
node src/cli.mjs scroll whatsapp up 700
node src/cli.mjs snapshot gmail --delta
node src/cli.mjs policy web.whatsapp.com commit_action ops
node src/cli.mjs approve whatsapp commit_action "#send-btn"
node src/cli.mjs click whatsapp "#send-btn" --token apr_...
node src/cli.mjs audit 30
node src/cli.mjs bug-pack http://localhost:3000
node src/cli.mjs visual-diff before.png after.png diff.png
node src/cli.mjs skill list
node src/cli.mjs skill run dev-rtl-smoke --var url=http://localhost:3000
```

## أدوات MCP (21 أداة)

`browser_status`, `whatsapp_brief`, `whatsapp_search`, `scroll_site`, `read_site`, `read_whatsapp_unread`, `read_whatsapp_chat`, `read_whatsapp_voice`, `snapshot_site`, `read_all_open_sites`, `open_site`, `screenshot_site`, `fill_draft`, `click_with_policy`, `check_policy`, `get_audit_log`, `run_bug_pack`, `list_skills`, `save_skill`, `run_skill`, `visual_diff`.

## الترخيص والأمان

- المجلدات الحساسة (`browser-profile/`، `dev-profile/`، `logs/`، `screenshots/`، `bug-packs/`) مستثناة عبر `.gitignore`.
- راجع [SECURITY.md](SECURITY.md) و[CONTRIBUTING.md](CONTRIBUTING.md) و[LICENSE](LICENSE) (`Apache-2.0`).
