/* Void — Intelligence.
   The triangle in the left rail opens a music and songwriting assistant: discovery and
   recommendations, artist/genre/cultural context, lyric writing and revision, prompts for
   AI music tools, and an honest account of what those tools cannot do. It is not a general
   chatbot, and the persona and guardrails live on the server (worker/intelligence), not
   here — a client-supplied system prompt is refused by the API.

   Nothing is proactive. This module never opens the panel by itself, never calls the model
   before the visitor presses send, has no microphone, no speech, no autoplay, and no timer
   running while the panel is closed. The transcript is saved device-locally through
   void-intelligence-store.js (IndexedDB, this origin only) and restored on the next visit;
   nothing is written unless the visitor sends, no identifier leaves the page, and only the
   last few turns are sent to the server, which keeps no transcript. If IndexedDB is
   unavailable the panel keeps working in memory for the life of the page.

   Recommendations arrive only as ids the server matched against the live Golden Folder
   catalogue. Nothing here invents an id, opens the Golden Folder, or starts playback: the
   catalogue stays behind the visitor's own choice.

   Both CONFIG values are the live production ones: the Worker at this host answers /health
   ready, and the sitekey is the public half of the owner's Turnstile widget. If either is ever
   reverted to a placeholder the panel opens, says so plainly, and asks nothing of the network. */
(function (global, doc) {
  'use strict';

  var CONFIG = {
    /* The intelligence Worker. Verified live: /health answers status ready. */
    base: 'https://void-intelligence.minoodar.workers.dev',
    /* A public widget identifier, not a secret: it ships in this file either way. */
    sitekey: '0x4AAAAAAGkm45-XVotKDOjQ',
    turnstileScript: 'https://challenges.cloudflare.com/turnstile/v0/api.js'
  };

  /* Local development override, the same convention the letters client already follows with
     __VOID_API_BASE__: a dev harness may point this panel at `wrangler dev` on its own port
     and at the all-pass test sitekey, without editing the shipped file. Loopback only, so a
     page can never be redirected to an arbitrary host through these globals, and a published
     page that does not define them is untouched. */
  var LOOPBACK = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;
  var devBase = global.__VOID_INTELLIGENCE_BASE__;
  if (typeof devBase === 'string' && LOOPBACK.test(devBase)) CONFIG.base = devBase.replace(/\/+$/, '');
  var devKey = global.__VOID_INTELLIGENCE_SITEKEY__;
  if (typeof devKey === 'string' && /^[A-Za-z0-9_-]{10,32}$/.test(devKey)) CONFIG.sitekey = devKey;

  var LIMITS = { historyKeep: 30, historySend: 6, maxChars: 1800, renderMax: 4000, requestMs: 40000, sessionMs: 15000, challengePollMs: 80, challengeWaitMs: 15000, challengeTokenMs: 12000 };
  var PLAYER_KEYS = { k: 1, m: 1, n: 1, p: 1, f: 1, w: 1, ArrowLeft: 1, ArrowRight: 1, ArrowUp: 1, ArrowDown: 1 };

  var STR = {
    en: {
      title: 'Void Intelligence',
      intro: 'Ask about music, or bring a lyric to work on.',
      hint: 'Explore music. Create something new.',
      adminEntry: 'Open Void Admin in a new tab',
      placeholder: 'Describe a mood, a song, a line that is not landing…',
      send: 'Send',
      stop: 'Stop',
      stopped: 'Stopped.',
      edit: 'Edit',
      editLabel: 'Edit your last message',
      draftClear: 'Clear',
      draftClearLabel: 'Clear the message',
      thinking: 'Thinking…',
      verifying: 'Confirming you are human…',
      close: 'Close',
      clear: 'New conversation',
      cleared: 'Started a new conversation.',
      retry: 'Try again',
      picks: 'From the Golden Folder',
      footnote: 'No microphone. No autoplay. This conversation is saved in this browser on this device.',
      footnoteTab: 'No microphone. No autoplay. This conversation stays in this tab.',
      interrupted: 'This reply stopped when the page closed. Ask again to continue.',
      history: 'Conversation history',
      historyBack: 'Back to the conversation',
      historyNew: 'New',
      historyEmpty: 'No conversations here yet. What you ask is saved in this browser.',
      historyMemory: 'This browser is not keeping saved history right now, so conversations last only while this tab is open.',
      historyUnavailable: 'Conversation history is unavailable in this page.',
      historyDeleteAll: 'Delete all conversations',
      historyDeleteAllConfirm: 'Delete every conversation from this browser? This cannot be undone.',
      historyDeleteOneConfirm: 'Delete “{title}” from this browser?',
      historyConfirmDelete: 'Delete',
      historyCancel: 'Cancel',
      historyRename: 'Rename',
      historyRemove: 'Delete',
      historyUntitled: 'Untitled conversation',
      prompts: 'Prompt library',
      promptsBack: 'Back to the conversation',
      promptsNew: 'New',
      promptsSearch: 'Search prompts',
      promptsSearchPlaceholder: 'Search prompts…',
      promptsFilterLabel: 'Filter by category',
      promptsEmpty: 'No prompts yet. Save the instructions you reuse, then send one when you need it.',
      promptsNoMatch: 'No prompt matches that search.',
      promptsUnavailable: 'The prompt library is unavailable in this page.',
      promptsMemory: 'This browser is not keeping the prompt library right now, so prompts last only while this tab is open.',
      promptFormNew: 'New prompt',
      promptFormEdit: 'Edit prompt',
      promptUntitled: 'Untitled prompt',
      promptTitle: 'Title',
      promptCategory: 'Category',
      promptText: 'Prompt text',
      promptSave: 'Save',
      promptCancel: 'Cancel',
      promptRequired: 'A title and prompt text are required.',
      promptLimit: 'The prompt library is full.',
      promptSaveFailed: 'The prompt could not be saved.',
      promptDeleteConfirm: 'Delete “{title}”? This cannot be undone.',
      promptDelete: 'Delete',
      promptRemove: 'Delete prompt',
      promptEdit: 'Edit prompt',
      promptStar: 'Favorite',
      promptUnstar: 'Remove from favorites',
      promptUse: 'Use',
      promptUseLabel: 'Insert “{title}” into the message',
      promptCopy: 'Copy',
      promptCopied: 'Copied',
      promptCopyFailed: 'Copy failed',
      promptTrimmed: 'That prompt is longer than one message allows, so it was shortened to fit.',
      promptAll: 'All',
      promptFavorites: 'Favorites',
      manage: 'Settings & data',
      manageOpen: 'Settings and data',
      manageClose: 'Close settings',
      manageHistoryNote: 'Open the saved conversations in this window.',
      manageHistoryOpen: 'Open conversation history',
      managePromptsNote: 'Open the prompts saved in this browser.',
      managePromptsOpen: 'Open prompt library',
      manageBackup: 'Backup & restore',
      manageBackupNote: 'Files stay in this browser. Nothing is uploaded.',
      manageExportHistory: 'Export conversation history',
      manageImportHistory: 'Import conversation history',
      manageExportPrompts: 'Export prompt library',
      manageImportPrompts: 'Import prompt library',
      backupMemory: 'This browser is not keeping data right now, so a backup lasts only while this tab is open.',
      backupPreviewHistory: 'History backup · {n} conversations · {m} messages.',
      backupPreviewPrompts: 'Prompt library backup · {n} prompts.',
      backupPreviewHistoryEmpty: 'History backup · no conversations.',
      backupPreviewPromptsEmpty: 'Prompt library backup · no prompts.',
      backupModeLabel: 'Restore mode',
      backupMerge: 'Merge',
      backupReplace: 'Replace',
      backupMergeHistory: 'Merge keeps the conversations already here and adds the ones in the file that are not here yet.',
      backupReplaceHistory: 'Replace removes every conversation here and writes the file instead.',
      backupMergePrompts: 'Merge keeps the prompts already here and adds the ones in the file that are not here yet.',
      backupReplacePrompts: 'Replace removes every prompt here and writes the file instead.',
      backupRestore: 'Restore',
      backupCancel: 'Cancel',
      backupConfirmHistory: 'Replace every conversation in this browser with the file? This cannot be undone.',
      backupConfirmPrompts: 'Replace every prompt in this browser with the file? This cannot be undone.',
      backupConfirmReplace: 'Replace',
      backupExportHistoryDone: 'Exported {n} conversations and {m} messages.',
      backupExportPromptsDone: 'Exported {n} prompts.',
      backupImportHistoryDone: 'Added {n} conversations and {m} messages.',
      backupImportPromptsDone: 'Added {n} prompts.',
      backupReplaceHistoryDone: 'Restored {n} conversations and {m} messages.',
      backupReplacePromptsDone: 'Restored {n} prompts.',
      backupSkipped: '{n} already in this browser were kept as they are.',
      backupInvalid: 'That file is not a Void backup this version can read.',
      backupVersion: 'That backup was made by a newer version of Void.',
      backupTooLarge: 'That file is larger than 5 MB and was not opened.',
      backupReadFailed: 'That file could not be read.',
      backupLimit: 'That backup would exceed the local limits, so nothing was changed.',
      backupStorageFailed: 'Nothing was changed because this browser refused the write.',
      backupUnavailable: 'Backup is unavailable in this page.',
      backupReading: 'Reading the file…',
      catImage: 'Image',
      catWriting: 'Writing',
      catAi: 'AI',
      catDevelopment: 'Development',
      catArchitecture: 'Architecture',
      catMusic: 'Music',
      catResearch: 'Research',
      catManagement: 'Management',
      catSystem: 'System',
      catTools: 'Tools & Workflow',
      catLab: 'Lab',
      catGeneral: 'General',
      notConfigured: 'The assistant is not connected yet — its service address still has to be filled in.',
      noTurnstile: 'The human check could not load. Check your connection and try again.',
      /* The retry button beside this sentence reads "Try again", so it asks in different words. */
      challengeTimeout: 'The human check is taking too long. Give it another try.',
      offline: 'You appear to be offline.',
      rateLimited: 'Too many requests. Try again in {n}.',
      capacity: 'The assistant has reached today’s limit. It returns tomorrow.',
      serviceDisabled: 'Void Intelligence is temporarily disabled. New requests are paused; please try again later.',
      providerFailed: 'The model did not answer. Try again in a moment.',
      timeout: 'The model took too long. Try again.',
      expired: 'Your session ended. Send that again.',
      tooLong: 'That is longer than one message allows. Split it.',
      unknown: 'Something went wrong on the way to the assistant.',
      minutes: '{n} min',
      seconds: '{n}s',
      you: 'You',
      assistant: 'Void',
      copy: 'Copy',
      copied: 'Copied',
      ariaLabel: 'Void Intelligence — music and songwriting assistant',
      inputLabel: 'Message for Void Intelligence',
      statusLabel: 'Assistant status'
    },
    fa: {
      title: 'هوش کهکشانی',
      intro: 'دربارهٔ موسیقی بپرس، یا یک ترانه برای کار کردن بیاور.',
      hint: 'موسیقی را کشف کن. چیزی تازه بساز.',
      adminEntry: 'باز کردن مدیریت Void Admin در تب تازه',
      placeholder: 'یک حال‌وهوا، یک آهنگ، یا بندی که نمی‌نشیند را بنویس…',
      send: 'بفرست',
      stop: 'توقف',
      stopped: 'متوقف شد.',
      edit: 'ویرایش',
      editLabel: 'ویرایش آخرین پیام شما',
      draftClear: 'پاک کردن',
      draftClearLabel: 'پاک کردن متن پیام',
      thinking: 'دارد فکر می‌کند…',
      verifying: 'در حال تأیید انسانی بودن…',
      close: 'بستن',
      clear: 'گفت‌وگوی تازه',
      cleared: 'گفت‌وگوی تازه آغاز شد.',
      retry: 'دوباره',
      picks: 'از پوشهٔ طلایی',
      footnote: 'بدون میکروفون. بدون پخش خودکار. این گفت‌وگو در همین مرورگر روی همین دستگاه ذخیره می‌شود.',
      footnoteTab: 'بدون میکروفون. بدون پخش خودکار. این گفت‌وگو فقط در همین تب می‌ماند.',
      interrupted: 'این پاسخ با بسته‌شدن صفحه نیمه‌کاره ماند. برای ادامه دوباره بپرس.',
      history: 'تاریخچهٔ گفت‌وگوها',
      historyBack: 'بازگشت به گفت‌وگو',
      historyNew: 'تازه',
      historyEmpty: 'هنوز گفت‌وگویی اینجا نیست. آنچه می‌پرسی در همین مرورگر ذخیره می‌شود.',
      historyMemory: 'این مرورگر همین حالا تاریخچه‌ای ذخیره نمی‌کند؛ گفت‌وگوها فقط تا باز بودن همین تب می‌مانند.',
      historyUnavailable: 'تاریخچهٔ گفت‌وگو در این صفحه در دسترس نیست.',
      historyDeleteAll: 'حذف همهٔ گفت‌وگوها',
      historyDeleteAllConfirm: 'همهٔ گفت‌وگوها از این مرورگر حذف شوند؟ این کار برگشت‌پذیر نیست.',
      historyDeleteOneConfirm: '«{title}» از این مرورگر حذف شود؟',
      historyConfirmDelete: 'حذف',
      historyCancel: 'انصراف',
      historyRename: 'تغییر نام',
      historyRemove: 'حذف',
      historyUntitled: 'گفت‌وگوی بی‌نام',
      prompts: 'کتابخانهٔ پرامپت',
      promptsBack: 'بازگشت به گفتگو',
      promptsNew: 'تازه',
      promptsSearch: 'جستجوی پرامپت',
      promptsSearchPlaceholder: 'جستجوی پرامپت…',
      promptsFilterLabel: 'فیلتر بر اساس دسته',
      promptsEmpty: 'هنوز پرامپتی اینجا نیست. دستورهایی را که بازبه‌کار می‌بری ذخیره کن و هر وقت خواستی بفرست.',
      promptsNoMatch: 'هیچ پرامپتی با این جستجو نمی‌خواند.',
      promptsUnavailable: 'کتابخانهٔ پرامپت در این صفحه در دسترس نیست.',
      promptsMemory: 'این مرورگر همین حالا کتابخانهٔ پرامپت را ذخیره نمی‌کند؛ پرامپت‌ها فقط تا باز بودن همین تب می‌مانند.',
      promptFormNew: 'پرامپت تازه',
      promptFormEdit: 'ویرایش پرامپت',
      promptUntitled: 'پرامپت بی‌نام',
      promptTitle: 'عنوان',
      promptCategory: 'دسته',
      promptText: 'متن پرامپت',
      promptSave: 'ذخیره',
      promptCancel: 'انصراف',
      promptRequired: 'عنوان و متن پرامپت لازم است.',
      promptLimit: 'کتابخانهٔ پرامپت پر است.',
      promptSaveFailed: 'پرامپت ذخیره نشد.',
      promptDeleteConfirm: '«{title}» حذف شود؟ این کار برگشت‌پذیر نیست.',
      promptDelete: 'حذف',
      promptRemove: 'حذف پرامپت',
      promptEdit: 'ویرایش پرامپت',
      promptStar: 'ستاره‌دار',
      promptUnstar: 'برداشتن از ستاره‌دارها',
      promptUse: 'استفاده',
      promptUseLabel: 'درج «{title}» در پیام',
      promptCopy: 'کپی',
      promptCopied: 'کپی شد',
      promptCopyFailed: 'کپی نشد',
      promptTrimmed: 'این پرامپت از اندازهٔ یک پیام بلندتر است و برای جا شدن کوتاه شد.',
      promptAll: 'همه',
      promptFavorites: 'ستاره‌دار',
      manage: 'تنظیمات و داده‌ها',
      manageOpen: 'تنظیمات و داده‌ها',
      manageClose: 'بستن تنظیمات',
      manageHistoryNote: 'گفت‌وگوهای ذخیره‌شده را در همین پنجره باز کن.',
      manageHistoryOpen: 'باز کردن تاریخچهٔ گفت‌وگوها',
      managePromptsNote: 'پرامپت‌های ذخیره‌شده در این مرورگر را باز کن.',
      managePromptsOpen: 'باز کردن کتابخانهٔ پرامپت',
      manageBackup: 'پشتیبان‌گیری و بازگردانی',
      manageBackupNote: 'فایل‌ها در همین مرورگر می‌مانند. چیزی بارگذاری نمی‌شود.',
      manageExportHistory: 'برون‌بری تاریخچهٔ گفت‌وگوها',
      manageImportHistory: 'درون‌ریزی تاریخچهٔ گفت‌وگوها',
      manageExportPrompts: 'برون‌بری کتابخانهٔ پرامپت',
      manageImportPrompts: 'درون‌ریزی کتابخانهٔ پرامپت',
      backupMemory: 'این مرورگر همین حالا داده‌ای نگه نمی‌دارد؛ پشتیبان فقط تا باز بودن همین تب می‌ماند.',
      backupPreviewHistory: 'پشتیبان تاریخچه · {n} گفت‌وگو · {m} پیام.',
      backupPreviewPrompts: 'پشتیبان کتابخانهٔ پرامپت · {n} پرامپت.',
      backupPreviewHistoryEmpty: 'پشتیبان تاریخچه · بدون گفت‌وگو.',
      backupPreviewPromptsEmpty: 'پشتیبان کتابخانهٔ پرامپت · بدون پرامپت.',
      backupModeLabel: 'حالت بازگردانی',
      backupMerge: 'ادغام',
      backupReplace: 'جایگزینی',
      backupMergeHistory: 'ادغام گفت‌وگوهای این‌جا را نگه می‌دارد و گفت‌وگوهای تازهٔ فایل را کنارشان می‌گذارد.',
      backupReplaceHistory: 'جایگزینی همهٔ گفت‌وگوهای این‌جا را برمی‌دارد و فایل را به‌جایشان می‌نشاند.',
      backupMergePrompts: 'ادغام پرامپت‌های این‌جا را نگه می‌دارد و پرامپت‌های تازهٔ فایل را کنارشان می‌گذارد.',
      backupReplacePrompts: 'جایگزینی همهٔ پرامپت‌های این‌جا را برمی‌دارد و فایل را به‌جایشان می‌نشاند.',
      backupRestore: 'بازگردانی',
      backupCancel: 'انصراف',
      backupConfirmHistory: 'همهٔ گفت‌وگوهای این مرورگر با فایل جایگزین شوند؟ این کار برگشت‌پذیر نیست.',
      backupConfirmPrompts: 'همهٔ پرامپت‌های این مرورگر با فایل جایگزین شوند؟ این کار برگشت‌پذیر نیست.',
      backupConfirmReplace: 'جایگزینی',
      backupExportHistoryDone: '‏{n} گفت‌وگو و {m} پیام برون‌بری شد.',
      backupExportPromptsDone: '‏{n} پرامپت برون‌بری شد.',
      backupImportHistoryDone: '‏{n} گفت‌وگو و {m} پیام افزوده شد.',
      backupImportPromptsDone: '‏{n} پرامپت افزوده شد.',
      backupReplaceHistoryDone: '‏{n} گفت‌وگو و {m} پیام بازگردانده شد.',
      backupReplacePromptsDone: '‏{n} پرامپت بازگردانده شد.',
      backupSkipped: '‏{n} مورد که از قبل این‌جا بود دست‌نخورده ماند.',
      backupInvalid: 'این فایل پشتیبانی از Void نیست که این نسخه بخواند.',
      backupVersion: 'این پشتیبان با نسخهٔ تازه‌تری از Void ساخته شده است.',
      backupTooLarge: 'این فایل بزرگ‌تر از ۵ مگابایت است و باز نشد.',
      backupReadFailed: 'این فایل خوانده نشد.',
      backupLimit: 'این پشتیبان از سقف‌های محلی می‌گذرد؛ چیزی تغییر نکرد.',
      backupStorageFailed: 'چیزی تغییر نکرد چون مرورگر نوشتن را نپذیرفت.',
      backupUnavailable: 'پشتیبان‌گیری در این صفحه در دسترس نیست.',
      backupReading: 'در حال خواندن فایل…',
      catImage: 'تصویر',
      catWriting: 'نوشتن',
      catAi: 'هوش مصنوعی',
      catDevelopment: 'توسعه',
      catArchitecture: 'معماری',
      catMusic: 'موسیقی',
      catResearch: 'پژوهش',
      catManagement: 'مدیریت',
      catSystem: 'سیستم',
      catTools: 'ابزارها و گردش کار',
      catLab: 'آزمایشگاه',
      catGeneral: 'عمومی',
      notConfigured: 'دستیار هنوز به سرویسش وصل نشده — نشانی آن باید وارد شود.',
      noTurnstile: 'بررسی انسانی بارگذاری نشد. اتصال را ببین و دوباره تلاش کن.',
      challengeTimeout: 'بررسی انسانی بیش از حد طول کشید. یک بار دیگر امتحان کن.',
      offline: 'به نظر می‌رسد آفلاین هستید.',
      rateLimited: 'درخواست‌ها زیاد بود. دوباره پس از {n}.',
      capacity: 'دستیار به سقف امروز رسیده است. فردا بازمی‌گردد.',
      serviceDisabled: 'سرویس هوش مصنوعی وُید موقتاً غیرفعال است. درخواست‌های جدید متوقف شده‌اند؛ لطفاً بعداً دوباره تلاش کنید.',
      providerFailed: 'مدل پاسخ نداد. کمی دیگر دوباره تلاش کن.',
      timeout: 'مدل دیر کرد. دوباره تلاش کن.',
      expired: 'جلسه تمام شد. دوباره بفرست.',
      tooLong: 'این از اندازهٔ یک پیام بلندتر است. تقسیمش کن.',
      unknown: 'چیزی در راه رسیدن به دستیار اشتباه شد.',
      minutes: '{n} دقیقه',
      seconds: '{n} ثانیه',
      you: 'شما',
      assistant: 'وید',
      copy: 'کپی',
      copied: 'کپی شد',
      ariaLabel: 'هوش کهکشانی — دستیار موسیقی و ترانه‌سرایی',
      inputLabel: 'پیام به هوش کهکشانی',
      statusLabel: 'وضعیت دستیار'
    }
  };

  var trigger = doc.getElementById('void-topnav-intelligence');
  var dialog = doc.getElementById('void-intelligence');
  if (!trigger || !dialog) return;

  var els = {
    title: dialog.querySelector('.void-intelligence__title'),
    hint: dialog.querySelector('.void-intelligence__hint'),
    adminEntry: dialog.querySelector('.void-intelligence__admin-entry'),
    log: dialog.querySelector('.void-intelligence__log'),
    empty: dialog.querySelector('.void-intelligence__empty'),
    emptyText: dialog.querySelector('.void-intelligence__empty-text'),
    status: dialog.querySelector('.void-intelligence__status'),
    input: dialog.querySelector('.void-intelligence__input'),
    counter: dialog.querySelector('.void-intelligence__count'),
    send: dialog.querySelector('.void-intelligence__send'),
    draftClear: dialog.querySelector('.void-intelligence__draft-clear'),
    clear: dialog.querySelector('.void-intelligence__clear'),
    closer: dialog.querySelector('.void-intelligence__close'),
    notice: dialog.querySelector('.void-intelligence__notice'),
    noticeText: dialog.querySelector('.void-intelligence__notice-text'),
    noticeRetry: dialog.querySelector('.void-intelligence__notice-retry'),
    turnstile: dialog.querySelector('.void-intelligence__turnstile'),
    footnote: dialog.querySelector('.void-intelligence__footnote'),
    presence: dialog.querySelector('.void-intelligence__presence'),
    presenceCanvas: dialog.querySelector('.void-intelligence__presence-canvas'),
    panel: dialog.querySelector('.void-intelligence__panel'),
    composer: dialog.querySelector('.void-intelligence__composer'),
    historyOpenBtn: dialog.querySelector('.void-intelligence__history-open'),
    historySection: dialog.querySelector('.void-intelligence__history'),
    historyBack: dialog.querySelector('.void-intelligence__history-back'),
    historyTitle: dialog.querySelector('.void-intelligence__history-title'),
    historyNew: dialog.querySelector('.void-intelligence__history-new'),
    historyNote: dialog.querySelector('.void-intelligence__history-note'),
    historyList: dialog.querySelector('.void-intelligence__history-list'),
    historyEmpty: dialog.querySelector('.void-intelligence__history-empty'),
    historyConfirm: dialog.querySelector('.void-intelligence__history-confirm'),
    historyConfirmText: dialog.querySelector('.void-intelligence__history-confirm-text'),
    historyConfirmDelete: dialog.querySelector('.void-intelligence__history-confirm-delete'),
    historyCancel: dialog.querySelector('.void-intelligence__history-cancel'),
    historyDeleteAll: dialog.querySelector('.void-intelligence__history-delete-all'),
    promptsOpenBtn: dialog.querySelector('.void-intelligence__prompts-open'),
    promptsSection: dialog.querySelector('.void-intelligence__prompts'),
    promptsBack: dialog.querySelector('.void-intelligence__prompts-back'),
    promptsTitle: dialog.querySelector('.void-intelligence__prompts-title'),
    promptsNew: dialog.querySelector('.void-intelligence__prompts-new'),
    promptsSearch: dialog.querySelector('.void-intelligence__prompts-search'),
    promptsNote: dialog.querySelector('.void-intelligence__prompts-note'),
    promptsFilters: dialog.querySelector('.void-intelligence__prompts-filters'),
    promptsList: dialog.querySelector('.void-intelligence__prompts-list'),
    promptsEmpty: dialog.querySelector('.void-intelligence__prompts-empty'),
    promptsConfirm: dialog.querySelector('.void-intelligence__prompts-confirm'),
    promptsConfirmText: dialog.querySelector('.void-intelligence__prompts-confirm-text'),
    promptsConfirmDelete: dialog.querySelector('.void-intelligence__prompts-confirm-delete'),
    promptsCancel: dialog.querySelector('.void-intelligence__prompts-cancel'),
    promptsForm: dialog.querySelector('.void-intelligence__prompts-form'),
    promptsName: dialog.querySelector('.void-intelligence__prompts-name'),
    promptsNameLabel: dialog.querySelector('.void-intelligence__prompts-name-label'),
    promptsCategory: dialog.querySelector('.void-intelligence__prompts-category'),
    promptsCategoryLabel: dialog.querySelector('.void-intelligence__prompts-category-label'),
    promptsText: dialog.querySelector('.void-intelligence__prompts-text'),
    promptsTextLabel: dialog.querySelector('.void-intelligence__prompts-text-label'),
    promptsFormNote: dialog.querySelector('.void-intelligence__prompts-form-note'),
    promptsFormCancel: dialog.querySelector('.void-intelligence__prompts-form-cancel'),
    promptsFormSave: dialog.querySelector('.void-intelligence__prompts-form-save'),
    gear: dialog.querySelector('.void-intelligence__gear'),
    manage: dialog.querySelector('.void-intelligence__manage'),
    manageTitle: dialog.querySelector('.void-intelligence__manage-title'),
    manageClose: dialog.querySelector('.void-intelligence__manage-close'),
    manageHistoryNote: dialog.querySelectorAll('.void-intelligence__manage-note')[0],
    managePromptsNote: dialog.querySelectorAll('.void-intelligence__manage-note')[1],
    manageBackupNote: dialog.querySelectorAll('.void-intelligence__manage-note')[2],
    manageHistoryHeading: dialog.querySelector('.void-intelligence__manage-history').parentNode.querySelector('.void-intelligence__manage-heading'),
    managePromptsHeading: dialog.querySelector('.void-intelligence__manage-prompts').parentNode.querySelector('.void-intelligence__manage-heading'),
    manageBackupHeading: dialog.querySelector('.void-intelligence__manage-backup .void-intelligence__manage-heading'),
    manageHistoryOpen: dialog.querySelector('.void-intelligence__manage-history'),
    managePromptsOpen: dialog.querySelector('.void-intelligence__manage-prompts'),
    manageMemory: dialog.querySelector('.void-intelligence__manage-memory'),
    manageExportHistory: dialog.querySelector('.void-intelligence__manage-export-history'),
    manageImportHistory: dialog.querySelector('.void-intelligence__manage-import-history'),
    manageExportPrompts: dialog.querySelector('.void-intelligence__manage-export-prompts'),
    manageImportPrompts: dialog.querySelector('.void-intelligence__manage-import-prompts'),
    manageFile: dialog.querySelector('.void-intelligence__manage-file'),
    manageStatus: dialog.querySelector('.void-intelligence__manage-status'),
    managePreview: dialog.querySelector('.void-intelligence__manage-preview'),
    managePreviewText: dialog.querySelector('.void-intelligence__manage-preview-text'),
    manageModesLabel: dialog.querySelector('.void-intelligence__manage-modes-label'),
    manageModeTexts: dialog.querySelectorAll('.void-intelligence__manage-mode-text'),
    manageModeInputs: dialog.querySelectorAll('.void-intelligence__manage-mode input'),
    manageModeNote: dialog.querySelector('.void-intelligence__manage-mode-note'),
    manageCancel: dialog.querySelector('.void-intelligence__manage-cancel'),
    manageRestore: dialog.querySelector('.void-intelligence__manage-restore'),
    manageConfirm: dialog.querySelector('.void-intelligence__manage-confirm'),
    manageConfirmText: dialog.querySelector('.void-intelligence__manage-confirm-text'),
    manageConfirmCancel: dialog.querySelector('.void-intelligence__manage-confirm-cancel'),
    manageConfirmReplace: dialog.querySelector('.void-intelligence__manage-confirm-replace')
  };
  var required = ['title', 'hint', 'log', 'empty', 'emptyText', 'status', 'input', 'counter', 'send', 'clear', 'closer', 'notice', 'noticeText', 'noticeRetry', 'turnstile', 'panel', 'gear', 'manage', 'manageClose'];
  for (var ri = 0; ri < required.length; ri++) {
    if (!els[required[ri]]) return;
  }

  var lang = detectLang();

  /* In-memory only. Never written to any storage API, and cleared on pagehide. */
  var history = [];
  var session = { token: '', expiresAt: 0 };
  var challenge = { state: 'idle', token: '' };
  /* Whether this deployment asks for a human check is the Worker's decision, not the
     page's: null means this page view has not asked yet, false that it asked and nothing
     is required, true that Turnstile is required. The asking is a real /v1/session
     request, so the answer arrives together with the session it mints. */
  var verification = null;
  var verificationProbe = null;
  var challengeWaiters = [];
  var challengeTimer = null;
  var widgetId = '';
  var busy = false;
  /* One turn at a time. `runSeq` invalidates every callback that belongs to a stopped or
     superseded request, and `activeCall` is the one AbortController Stop can reach. */
  var runSeq = 0;
  var activeCall = null;
  /* When the current turn began; a click in the first moments is the tail of the Send
     double click rather than a request to stop. */
  var busySince = 0;
  /* Set while the newest prompt is loaded back into the composer for an in-place rewrite. */
  var editState = null;
  var turnId = 0;
  var retryText = '';
  var queuedText = '';
  /* The filament mark follows the conversation, never a clock. `composing` becomes true the moment
     the visitor starts writing the next turn, which is what returns the mark from "speaking" to its
     resting state; it is cleared by an actual send. */
  var composing = false;
  var lastPresence = '';

  /* Device-local transcript, optional by design: a missing or refusing store leaves the panel
     exactly as it was, memory-only, and no call below is allowed to block a request. */
  var store = global.VoidIntelligenceStore || null;
  var storeMode = 'unknown';
  var activeId = '';
  var conversationCreating = null;

  /* The saved-conversation view lives inside this same window: no second dialog, no
     toolbar. `editingId` is the one title being renamed and `pendingDelete` the one
     confirmation the strip below the list is asking for. */
  var historyOpen = false;
  var historyBusy = false;
  var lastList = [];
  var editingId = '';
  var cancelRename = null;
  var pendingDelete = null;

  /* The prompt library is a second face of the same window. `promptEditingId` empty means the
     form is creating; `promptFormOpen` is the single source of truth for that state because an
     empty id is also valid while the form is closed. */
  var PROMPT_CATEGORIES = [
    { id: 'music', key: 'catMusic' },
    { id: 'writing', key: 'catWriting' },
    { id: 'ai', key: 'catAi' },
    { id: 'image', key: 'catImage' },
    { id: 'development', key: 'catDevelopment' },
    { id: 'architecture', key: 'catArchitecture' },
    { id: 'research', key: 'catResearch' },
    { id: 'management', key: 'catManagement' },
    { id: 'system', key: 'catSystem' },
    { id: 'tools', key: 'catTools' },
    { id: 'lab', key: 'catLab' },
    { id: 'general', key: 'catGeneral' }
  ];
  var promptsOpen = false;
  var promptsBusy = false;
  var promptList = [];
  var promptFilter = 'all';
  var promptQuery = '';
  var promptEditingId = '';
  var promptFormOpen = false;
  var pendingPromptDelete = null;

  /* The settings gateway is one gear in the lower utility row. It opens a
     nested dialog inside this same window; backup buttons exist only there, so
     the composer never grows a toolbar. `managePending` is the parsed file
     waiting behind the preview, and `manageConfirming` the second, explicit
     Replace question. */
  var BACKUP_VERSION = 1;
  var BACKUP_HISTORY_FORMAT = 'void-intelligence-history';
  var BACKUP_PROMPTS_FORMAT = 'void-intelligence-prompts';
  var BACKUP_MAX_BYTES = 5 * 1024 * 1024;
  var manageBusy = false;
  var managePending = null;
  var manageConfirming = false;
  var manageImportKind = '';

  function detectLang() {
    try {
      var declared = (doc.documentElement.getAttribute('lang') || '').toLowerCase();
      var nav = ((global.navigator && (global.navigator.language || global.navigator.userLanguage)) || '').toLowerCase();
      if (declared.indexOf('fa') === 0 || nav.indexOf('fa') === 0) return 'fa';
    } catch (e) {}
    return 'en';
  }

  function S(key) {
    var pack = STR[lang] || STR.en;
    return pack[key] !== undefined ? pack[key] : STR.en[key];
  }

  function fill(template, value) {
    /* A function replacement keeps a title that happens to contain "$&" or "$1" literal. */
    return String(template)
      .replace('{n}', function () { return value; })
      .replace('{title}', function () { return value; });
  }

  function fillCounts(template, count, total) {
    return String(template)
      .replace('{n}', function () { return count; })
      .replace('{m}', function () { return total; });
  }

  function noop() {}

  function storeReady() {
    return !!store && typeof store.appendTurnPair === 'function' && typeof store.updateAssistant === 'function';
  }

  function promptsReady() {
    return !!store && typeof store.listPrompts === 'function' && typeof store.createPrompt === 'function' &&
      typeof store.updatePrompt === 'function' && typeof store.deletePrompt === 'function';
  }

  function backupReady() {
    return !!store && typeof store.exportHistory === 'function' &&
      typeof store.importHistory === 'function' && typeof store.inspectHistory === 'function' &&
      typeof store.exportPrompts === 'function' && typeof store.importPrompts === 'function' &&
      typeof store.inspectPrompts === 'function';
  }

  function promptCategoryLabel(id) {
    for (var i = 0; i < PROMPT_CATEGORIES.length; i++) {
      if (PROMPT_CATEGORIES[i].id === id) return S(PROMPT_CATEGORIES[i].key);
    }
    return S('catGeneral');
  }

  /* Same ordered-subsequence rule the source extension uses for its prompt finder: every
     character of the query must appear in order, not necessarily together. */
  function promptMatches(query, text) {
    if (!query) return true;
    if (!text) return false;
    var q = query.toLowerCase();
    var t = text.toLowerCase();
    var qi = 0;
    for (var i = 0; i < t.length && qi < q.length; i++) {
      if (t.charAt(i) === q.charAt(qi)) qi++;
    }
    return qi === q.length;
  }

  /* The device sentence is only true once the database actually answered; until then, and in
     memory mode, the tab-scoped wording stays. */
  function updateFootnote() {
    if (!els.footnote) return;
    els.footnote.textContent = storeMode === 'idb' ? S('footnote') : S('footnoteTab');
  }

  function humanise(seconds) {
    var n = Math.max(1, Math.round(Number(seconds) || 0));
    if (n < 120) return fill(S('seconds'), n);
    return fill(S('minutes'), Math.round(n / 60));
  }

  function placeholder(value) {
    return !value || value.indexOf('REPLACE') !== -1;
  }

  function configured() {
    if (placeholder(CONFIG.base) || placeholder(CONFIG.sitekey)) return false;
    /* Production is https-only; plain http is admitted solely for the loopback override. */
    return /^https:\/\//.test(CONFIG.base) || LOOPBACK.test(CONFIG.base);
  }

  /* ---------------------------------------------------------------- */
  /* filament presence mark                                           */
  /* ---------------------------------------------------------------- */

  /* The head carries a small canvas that speaks the same Aperture language as the rest of
     Void. It is deliberately its own tiny host rather than a client of the global VoidAperture:
     VoidFilaments is a single stateful engine, and the identity layer on the black disc owns it
     when ?aperture=1 is on. So this reads the engine only for what it exports as pure data —
     the compiled segment tables, the palette, the taper and line-gain constants, evalCubic and
     easeInOutCubic — and keeps its own morph state on a private canvas, so the two never fight
     over one frame budget. Nothing here mutates VoidFilaments or the disc. */
  var FIL_SCRIPT = 'void-filaments.js?v=20261204b&void-release=ca8075a11d64fdde3a1f84ce25c6c05dc6e9b9ce';
  var PRESENCE_FILL = 0.72;   /* the engine's own envelope: 1.0 of the disc's own geometry */
  var PRESENCE_ALPHA = 0.66;  /* master alpha: restrained, never a bright fill */
  var PRESENCE_WEIGHT = 2.35; /* widths are tuned for a 440px disc; a 62px mark needs lifting */
  var PRESENCE_SAMPLES = 24;  /* points per segment: enough for a smooth hairline at this size */

  function reducedMotion() {
    try {
      var mq = global.matchMedia && global.matchMedia('(prefers-reduced-motion: reduce)');
      return !!(mq && mq.matches);
    } catch (e) { return false; }
  }
  function lowFx() {
    try { return doc.documentElement.classList.contains('void-lowfx'); } catch (e) { return false; }
  }

  var Presence = (function () {
    var canvas = els.presenceCanvas;
    var ctx = null;
    if (canvas && canvas.getContext) { try { ctx = canvas.getContext('2d'); } catch (e) { ctx = null; } }
    var FIL = null, loading = null;
    var cssSize = 0, dpr = 1;
    var cur = 'Concentric', from = 'Concentric';
    var t0 = 0, morphing = false, running = false, raf = 0;
    var MORPH_MS = 760;

    if (!ctx) return { ready: false, setForm: function () {}, update: function () {}, stop: function () {} };

    function nowMs() { return global.performance && performance.now ? performance.now() : Date.now(); }
    function isStatic() { return reducedMotion() || lowFx() || doc.hidden === true; }

    function load() {
      if (FIL) return Promise.resolve(FIL);
      if (loading) return loading;
      if (global.VoidFilaments && global.VoidFilaments.segments) {
        FIL = global.VoidFilaments; return Promise.resolve(FIL);
      }
      loading = new Promise(function (resolve) {
        function done() {
          FIL = (global.VoidFilaments && global.VoidFilaments.segments) ? global.VoidFilaments : null;
          loading = null; resolve(FIL);
        }
        var existing = doc.querySelector('script[data-void-filaments]');
        if (existing && global.VoidFilaments) return done();
        var s = existing;
        if (!s) {
          s = doc.createElement('script');
          s.src = FIL_SCRIPT;
          s.async = true;
          s.setAttribute('data-void-filaments', '1');
          (doc.head || doc.documentElement).appendChild(s);
        }
        s.addEventListener('load', done);
        s.addEventListener('error', function () { loading = null; resolve(null); });
      });
      return loading;
    }

    /* Read live rather than cached: the engine's table can be re-pointed by a geometry-variant
       switch, and segments() is a property lookup on a prebuilt array, so there is nothing to gain
       by holding a reference that could go stale. */
    function flat(name) {
      if (!FIL) return null;
      var seg = FIL.segments(name);
      return (seg && seg.length) ? seg : null;
    }

    function measure() {
      var r = canvas.getBoundingClientRect();
      var w = Math.max(1, Math.round(r.width));
      var d = Math.min(2, global.devicePixelRatio || 1);
      if (w === cssSize && d === dpr) return;
      cssSize = w; dpr = d;
      canvas.width = Math.round(w * d);
      canvas.height = Math.round(w * d);
      ctx.setTransform(d, 0, 0, d, 0, 0);
    }

    function mix(a, b, e) { return [a[0] + (b[0] - a[0]) * e, a[1] + (b[1] - a[1]) * e]; }

    /* Same stroke algebra as void-filaments.js draw()/filamentPoints()/strokePoints(): the
       interpolation of control points and weight, the sin(u*PI)^TAPER_EXP taper, the width from
       WIDTH_SHAPE and lineGain, the 0.55+0.45*taper alpha, the additive 'lighter' composite and the
       circular clip. Two adaptations, both deliberate: the widths are lifted by PRESENCE_WEIGHT
       because they are authored for a 440px disc and would all collapse onto THIN_FLOOR at 62px,
       and the bright source-over core pass is omitted — at this size it lands under a device pixel.
       The reference's Lips/Ear shimmer is dropped too: a 4.2 rad/s jitter is exactly the
       high-frequency motion a small resting mark should not carry. */
    function render(now) {
      if (!ctx || !FIL) return;
      measure();
      var staticFrame = isStatic();
      var t = staticFrame ? 0 : now * 0.001;
      var e = 1;
      if (morphing && !staticFrame) e = FIL.easeInOutCubic(Math.min(1, (now - t0) / MORPH_MS));
      var a = flat(from) || flat(cur), b = flat(cur);
      if (!a || !b) return;
      var C = FIL.constants, ec = FIL.evalCubic;
      var WS = C.WIDTH_SHAPE || { base: 0.18, taper: 1.10 };
      var LIFT = C.COL_LIFT || { silver: [222, 238, 252], blue: [96, 154, 206] };
      var cx = cssSize / 2, cy = cssSize / 2, apR = cssSize * 0.5;
      var scale = apR * (PRESENCE_FILL / (C.ENVELOPE || 0.72)) * 0.96;
      var gain = C.lineGain ? C.lineGain(apR) : 2.1;
      var breath = Math.sin(t * Math.PI * 2 * (C.BREATH_HZ || 0.12)) * (C.BREATH_AMP || 0.018);
      var floor = C.THIN_FLOOR || 0.62;
      var n = Math.min(a.length, b.length), k, i;
      ctx.clearRect(0, 0, cssSize, cssSize);
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, apR, 0, Math.PI * 2);
      ctx.clip();
      ctx.globalCompositeOperation = 'lighter';
      ctx.lineCap = 'round';
      for (k = 0; k < n; k++) {
        var sa = a[k], sb = b[k];
        var p0 = mix(sa.p0, sb.p0, e), c1 = mix(sa.c1, sb.c1, e), c2 = mix(sa.c2, sb.c2, e), p1 = mix(sa.p1, sb.p1, e);
        var weight = sa.weight + (sb.weight - sa.weight) * e;
        var base = LIFT[e < 0.5 ? sa.colorRole : sb.colorRole] || LIFT.blue;
        var prevX = 0, prevY = 0, hasPrev = false;
        for (i = 0; i <= PRESENCE_SAMPLES; i++) {
          var u = i / PRESENCE_SAMPLES;
          var p = ec(p0, c1, c2, p1, u);
          var taper = Math.pow(Math.sin(u * Math.PI), C.TAPER_EXP || 0.62);
          var x = cx + p[0] * (1 + breath) * scale, y = cy + p[1] * (1 + breath) * scale;
          var w = Math.max(floor, weight * (WS.base + WS.taper * taper) * (apR / 220) * 1.15 * gain) * PRESENCE_WEIGHT;
          if (hasPrev) {
            var midAlpha = PRESENCE_ALPHA * 0.96 * (0.55 + 0.45 * taper);
            if (midAlpha > 0.002) {
              ctx.beginPath();
              ctx.moveTo(prevX, prevY);
              ctx.lineTo(x, y);
              ctx.strokeStyle = 'rgba(' + base[0] + ', ' + base[1] + ', ' + base[2] + ', ' + midAlpha.toFixed(3) + ')';
              ctx.lineWidth = w;
              ctx.stroke();
            }
          }
          prevX = x; prevY = y; hasPrev = true;
        }
      }
      ctx.restore();
    }

    /* Idle (Concentric) freezes once settled — a resting mark costs nothing. Thinking and
       speaking keep a gentle loop alive so the form breathes while there is something happening. */
    function shouldRun() { return dialog.open && !isStatic() && (morphing || cur !== 'Concentric'); }

    function stopLoop() {
      if (raf) { global.cancelAnimationFrame(raf); raf = 0; }
      running = false;
    }
    function frame() {
      if (!running) return;
      var t = nowMs();
      render(t);
      if (morphing && (t - t0) >= MORPH_MS) { morphing = false; from = cur; }
      if (!shouldRun()) { stopLoop(); render(nowMs()); return; }
      raf = global.requestAnimationFrame(frame);
    }
    function startLoop() {
      if (running || !shouldRun()) return;
      running = true;
      raf = global.requestAnimationFrame(frame);
    }

    function update() {
      if (!ctx) return;
      if (!dialog.open) { stopLoop(); return; }
      if (!FIL) { load().then(function (f) { if (f) { from = cur; render(nowMs()); startLoop(); } }); return; }
      measure();
      if (isStatic()) { stopLoop(); render(nowMs()); return; }
      startLoop();
    }

    function setForm(name) {
      if (!name || name === cur) { if (name === cur) update(); return; }
      if (isStatic() || !FIL) { from = name; cur = name; morphing = false; }
      else { from = cur; cur = name; t0 = nowMs(); morphing = true; }
      update();
    }

    return {
      ready: true,
      setForm: setForm,
      update: update,
      stop: function () { stopLoop(); }
    };
  })();

  function presenceFormFor(state) {
    if (state === 'thinking') return 'Owl';
    if (state === 'speaking') return 'Lips';
    return 'Concentric';
  }

  /* One place decides the mark, from real lifecycle facts only: submitted and processing ->
     thinking; a completed answer on screen -> speaking; everything else (open, error, retry,
     new conversation, the visitor starting the next message) -> the resting Concentric eye. */
  function presenceState() {
    if (!dialog.open) return 'off';
    if (busy) return 'thinking';
    var last = history.length ? history[history.length - 1] : null;
    if (!composing && last && last.role === 'assistant' && last.state === 'done') return 'speaking';
    return 'idle';
  }

  function syncPresence() {
    var st = presenceState();
    if (st !== lastPresence) {
      lastPresence = st;
      if (st === 'off') dialog.removeAttribute('data-presence');
      else dialog.setAttribute('data-presence', st);
    }
    Presence.setForm(presenceFormFor(st));
  }

  /* ---------------------------------------------------------------- */
  /* static text                                                      */
  /* ---------------------------------------------------------------- */

  function paintStatic() {
    dialog.setAttribute('dir', lang === 'fa' ? 'rtl' : 'ltr');
    dialog.setAttribute('aria-label', S('ariaLabel'));
    els.title.textContent = S('title');
    els.hint.textContent = S('hint');
    if (els.adminEntry) els.adminEntry.setAttribute('aria-label', S('adminEntry'));
    els.emptyText.textContent = S('intro');
    els.input.setAttribute('placeholder', S('placeholder'));
    els.input.setAttribute('aria-label', S('inputLabel'));
    els.status.setAttribute('aria-label', S('statusLabel'));
    /* The glyph stays in markup: this button is a 30px circle, so writing the phrase into it
       as text spills over the close button and past the panel edge. */
    els.clear.setAttribute('aria-label', S('clear'));
    els.clear.setAttribute('title', S('clear'));
    els.closer.setAttribute('aria-label', S('close'));
    els.closer.setAttribute('title', S('close'));
    els.noticeRetry.textContent = S('retry');
    if (els.draftClear) {
      els.draftClear.textContent = S('draftClear');
      els.draftClear.setAttribute('aria-label', S('draftClearLabel'));
      els.draftClear.setAttribute('title', S('draftClearLabel'));
    }
    paintHistoryText();
    paintPromptsText();
    paintManageText();
    updateFootnote();
    labelSend();
    renderLog();
    applyTrigger();
  }

  /* While a reply travels the same button in the same place becomes Stop; nothing else in the
     composer moves, so the control does not jump under the pointer. */
  function labelSend() {
    els.send.textContent = busy ? S('stop') : (retryText ? S('retry') : S('send'));
    if (busy) els.send.setAttribute('data-action', 'stop');
    else els.send.removeAttribute('data-action');
  }

  function applyTrigger() {
    trigger.removeAttribute('aria-disabled');
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.setAttribute('aria-expanded', dialog.open ? 'true' : 'false');
    trigger.setAttribute('aria-label', S('ariaLabel'));
    trigger.setAttribute('title', S('title'));
  }

  /* ---------------------------------------------------------------- */
  /* open and close                                                   */
  /* ---------------------------------------------------------------- */

  function focusSoft(node) {
    if (node && node.focus) { try { node.focus({ preventScroll: true }); } catch (e) {} }
  }

  /* Another panel on top owns the keyboard, exactly as in the destinations menu. */
  function covered() {
    var open = doc.querySelectorAll('dialog[open]'), i;
    for (i = 0; i < open.length; i++) { if (open[i] !== dialog) return true; }
    return false;
  }

  function open() {
    /* A window reopened from a saved-conversation view always lands on the conversation:
       the native close event runs in a queued task, and a stale reset must not close the
       history view the visitor has already opened in this new visit. */
    closeManage(false);
    closeHistoryView(false);
    closePromptsView(false);
    closeResetPending = false;
    if (!dialog.open) {
      try { dialog.showModal(); } catch (e) { dialog.setAttribute('open', ''); }
    }
    applyTrigger();
    syncPresence();
    if (!configured()) {
      showNotice(S('notConfigured'), false);
      els.input.disabled = true;
      els.send.disabled = true;
      focusSoft(els.closer);
      return;
    }
    els.input.disabled = false;
    /* Busy means Stop, and Stop must be reachable: reopening the window mid-answer keeps the
       control live instead of freezing it disabled. */
    els.send.disabled = false;
    labelSend();
    showNotice('', false);
    ensureReady();
    focusSoft(els.input);
  }

  /* Set on the way out, applied in the 'close' handler: the closing steps run in a queued task
     and finish with the browser's own focus restore, which would otherwise land on <body>
     because the element it wants back — the composer — is inside the window just closed. */
  var wantFocusBack = false;
  /* The close event that belongs to this close() and not to an earlier visit: a queued
     event is discarded if open() has already run again. */
  var closeResetPending = false;

  function close(refocus) {
    if (!dialog.open) return;
    closeManage(false);
    wantFocusBack = refocus !== false;
    closeResetPending = true;
    try { dialog.close(); } catch (e) { dialog.removeAttribute('open'); wantFocusBack = false; focusSoft(trigger); }
  }

  trigger.addEventListener('click', function (e) {
    e.preventDefault();
    if (dialog.open) close(false); else open();
  });
  els.closer.addEventListener('click', function () { close(); });
  dialog.addEventListener('click', function (e) { if (e.target === dialog) close(false); });
  /* The nested settings dialog raises its own cancel; this one only owns the outer window. */
  dialog.addEventListener('cancel', function (e) {
    if (e.target !== dialog) return;
    e.preventDefault();
    close();
  });
  /* 'close' runs after the browser has put its own focus back, so this is where the mark gets
     the caret it lost — and it is the only place that keeps aria-expanded honest. */
  dialog.addEventListener('close', function () {
    applyTrigger();
    syncPresence();
    if (els.manage && !els.manage.open) resetManageState();
    els.gear.setAttribute('aria-expanded', 'false');
    /* A window closed from the history view reopens on the conversation itself. The reset
       runs only for the close() that queued this event; open() has already reset the view
       synchronously, so a stale event must not close a view opened since. */
    if (closeResetPending) {
      closeResetPending = false;
      if (historyOpen) {
        historyOpen = false;
        dialog.removeAttribute('data-view');
        editingId = '';
        pendingDelete = null;
        if (els.historyConfirm) els.historyConfirm.hidden = true;
        els.historyOpenBtn.setAttribute('aria-expanded', 'false');
      }
      if (promptsOpen) {
        promptsOpen = false;
        promptFormOpen = false;
        promptEditingId = '';
        pendingPromptDelete = null;
        dialog.removeAttribute('data-view');
        if (els.promptsSection) els.promptsSection.classList.remove('is-editing');
        if (els.promptsForm) els.promptsForm.hidden = true;
        if (els.promptsConfirm) els.promptsConfirm.hidden = true;
        if (els.promptsNew) els.promptsNew.hidden = false;
        if (els.promptsOpenBtn) els.promptsOpenBtn.setAttribute('aria-expanded', 'false');
      }
    }
    /* A check that never answered must not outlive the window it was waiting inside: the held
       text is handed back to Send, and no notice is raised for a door the visitor closed. */
    if (challenge.state === 'pending') failChallenge('closed', true);
    if (wantFocusBack) { wantFocusBack = false; setTimeout(function () { focusSoft(trigger); }, 0); }
  });

  /* ---------------------------------------------------------------- */
  /* notice lane                                                      */
  /* ---------------------------------------------------------------- */

  function showNotice(text, canRetry) {
    if (!text) {
      els.notice.hidden = true;
      els.noticeText.textContent = '';
      return;
    }
    els.noticeText.textContent = text;
    els.noticeRetry.hidden = !canRetry;
    els.notice.hidden = false;
  }

  els.noticeRetry.addEventListener('click', function () {
    showNotice('', false);
    resetChallenge();
    ensureReady();
    syncPresence();
    /* A turn that failed before it was created leaves its text in the input; a turn that was
       refused hands it back as retryText. Either way the button re-sends the same message. */
    if (retryText) submit(retryText);
    else if (els.input.value) submit(els.input.value);
  });

  /* ---------------------------------------------------------------- */
  /* Turnstile                                                        */
  /* ---------------------------------------------------------------- */

  /* The widget either answers, errors, or says nothing at all: api.js can load and the iframe can
     mount without a callback ever arriving. Only the third case needs a clock, because the first
     two are already reported by Cloudflare. */
  function clearChallengeTimer() {
    if (challengeTimer) { clearTimeout(challengeTimer); challengeTimer = null; }
  }

  function armChallengeTimer() {
    clearChallengeTimer();
    challengeTimer = setTimeout(function () {
      challengeTimer = null;
      if (challenge.state === 'pending') failChallenge('timeout');
    }, LIMITS.challengeTokenMs);
  }

  /* api.js raises its own load event a few dozen milliseconds before it publishes
     window.turnstile (measured: 36 ms apart on a warm cache), and it never re-fires for a script
     that is already in the document. Checking once at either moment therefore refuses a widget
     that would have rendered a heartbeat later, so the API itself is waited for instead. */
  function turnstileApi() {
    var t = global.turnstile;
    return t && typeof t.render === 'function' ? t : null;
  }

  function loadTurnstile() {
    return new Promise(function (resolve, reject) {
      var timer = null;
      var settled = false;
      function stop() { if (timer) { clearInterval(timer); timer = null; } }
      function done(api) { stop(); if (!settled) { settled = true; resolve(api); } }
      function fail(reason) { stop(); if (!settled) { settled = true; reject(new Error(reason)); } }

      var have = turnstileApi();
      if (have) return done(have);

      var script = null, all = doc.getElementsByTagName('script'), i;
      for (i = 0; i < all.length; i++) {
        if (all[i].getAttribute('data-void-turnstile') === '1') { script = all[i]; break; }
      }
      /* A script that already failed to load will never load on a second wait, and a retry is
         exactly what the notice button is for, so drop it and ask again. */
      if (script && script.getAttribute('data-void-turnstile-failed') === '1') {
        try { script.parentNode.removeChild(script); } catch (e) {}
        script = null;
      }
      if (!script) {
        script = doc.createElement('script');
        script.src = CONFIG.turnstileScript + '?render=explicit';
        script.async = true;
        script.setAttribute('data-void-turnstile', '1');
        script.addEventListener('error', function () {
          script.setAttribute('data-void-turnstile-failed', '1');
          fail('blocked');
        });
        (doc.head || doc.documentElement).appendChild(script);
      }

      var waited = 0;
      timer = setInterval(function () {
        var api = turnstileApi();
        if (api) return done(api);
        waited += LIMITS.challengePollMs;
        if (waited >= LIMITS.challengeWaitMs) fail('no api');
      }, LIMITS.challengePollMs);
    });
  }

  /* A visitor may send once the panel holds what this deployment asked for: nothing at all
     when the server-side setting has the human check off, a token when it has it on. */
  function sendable() {
    return verification === false || challenge.state === 'ready' || !!challenge.token;
  }

  /* Ask the Worker by doing the thing that has to be done anyway. A bare /v1/session
     request is accepted when verification is off — and the answer carries the session, so
     challenges.cloudflare.com is never fetched — and it is refused with `challenge_failed`
     when verification is on, which is the instruction to run the widget path below
     untouched. A refusal here is a 400 that spends nothing: no quota, no ledger row. */
  function ensureReady() {
    if (!configured()) return Promise.resolve(false);
    if (verification === false) return Promise.resolve(true);
    if (verification === true) return ensureChallenge();
    if (!verificationProbe) {
      verificationProbe = post('/v1/session', {}, '', LIMITS.sessionMs).then(function (res) {
        verificationProbe = null;
        if (res.status === 200 && res.data && res.data.ok && res.data.token) {
          verification = false;
          session.token = res.data.token;
          session.expiresAt = Number(res.data.expires_at) || 0;
          setStatus('', '');
          drain(true);
          return true;
        }
        if (res.status === 400 && res.data && res.data.error === 'challenge_failed') {
          verification = true;
          return ensureChallenge();
        }
        /* Offline, a refused origin, or a Worker that cannot answer. While the visitor is
           waiting on that Send the message goes to the retry button with an explanation,
           exactly as a widget that never loads would; while nobody has asked for anything
           the panel stays quiet and the next open or send asks again. */
        if (queuedText) failChallenge(res.network ? 'offline' : 'probe');
        return false;
      });
    }
    return verificationProbe;
  }

  /* One challenge per panel session, armed on first open and re-armed when it is spent or
     refused: the token is single-use and short-lived, so it is never minted on page load. */
  function ensureChallenge() {
    if (!configured()) return Promise.resolve(false);
    if (challenge.state === 'ready') return Promise.resolve(true);
    if (challenge.state === 'pending') {
      return new Promise(function (resolve) { challengeWaiters.push(resolve); });
    }
    challenge.state = 'pending';
    setStatus(S('verifying'), 'pending');
    return loadTurnstile()
      .then(function (api) {
        /* The armed widget is only useful once the token arrives, so this resolves through the
           same waiters as the first arm. Returning straight from render() made every re-arm look
           like a refused check to the caller that asked for it.
           api.ready() is not called, on purpose: Cloudflare throws "Remove async/defer from the
           Turnstile api.js script tag before using turnstile.ready()" for an async tag, and this
           tag has to stay async because it is injected when the panel opens. loadTurnstile()
           already waits until the object carries render(), which is what ready() would promise. */
        return new Promise(function (resolve) {
          challengeWaiters.push(resolve);
          if (widgetId && api.remove) { try { api.remove(widgetId); } catch (e) {} }
          widgetId = '';
          els.turnstile.textContent = '';
          els.turnstile.hidden = false;
          widgetId = api.render(els.turnstile, {
            sitekey: CONFIG.sitekey,
            /* normal | flexible | compact. 'flex' is not one of them and the widget throws
               TurnstileError on it; 'flexible' is the responsive width this panel wants. */
            size: 'flexible',
            appearance: 'interaction-only',
            theme: 'dark',
            callback: function (token) {
              clearChallengeTimer();
              challenge.state = 'ready';
              challenge.token = token;
              els.turnstile.hidden = true;
              setStatus('', '');
              drain(true);
            },
            'error-callback': function () { failChallenge(); },
            'expired-callback': function () { challenge.state = 'expired'; challenge.token = ''; },
            'timeout-callback': function () { challenge.state = 'expired'; challenge.token = ''; }
          });
          /* Without this the panel sat on "Confirming you are human…" forever, holding the typed
             message with no explanation and no way out: a silent widget is indistinguishable from
             a slow one from here, so the wait is bounded and expires into the retry path. */
          armChallengeTimer();
        });
      })
      .catch(function () { failChallenge(); });
  }

  function failChallenge(reason, quiet) {
    clearChallengeTimer();
    challenge.state = 'failed';
    challenge.token = '';
    els.turnstile.hidden = true;
    setStatus('', '');
    /* Whatever was waiting on the widget stays reachable: Send becomes "Try again" with the
       same text, so a blocked check never silently discards what was typed. */
    if (queuedText) {
      retryText = queuedText;
      queuedText = '';
      labelSend();
    }
    /* quiet = the visitor walked away rather than being refused, so nothing is announced. */
    if (quiet) showNotice('', false);
    else if (reason === 'timeout') showNotice(S('challengeTimeout'), true);
    else if (reason === 'offline') showNotice(S('offline'), true);
    /* A discovery request that the Worker refused or could not answer is not a widget problem,
       and saying "the human check could not load" in a deployment that asks for no check would
       name a thing the visitor never saw. */
    else if (reason === 'probe') showNotice(S('unknown'), true);
    else showNotice(S('noTurnstile'), true);
    drain(false);
  }

  function drain(ok) {
    var waiters = challengeWaiters.splice(0, challengeWaiters.length);
    for (var i = 0; i < waiters.length; i++) waiters[i](ok);
    if (ok && queuedText) {
      var text = queuedText;
      queuedText = '';
      submit(text);
    }
  }

  function resetChallenge() {
    clearChallengeTimer();
    challenge = { state: 'idle', token: '' };
    session = { token: '', expiresAt: 0 };
    if (global.turnstile && widgetId && global.turnstile.remove) {
      try { global.turnstile.remove(widgetId); } catch (e) {}
    }
    widgetId = '';
  }

  /* ---------------------------------------------------------------- */
  /* status line                                                      */
  /* ---------------------------------------------------------------- */

  function setStatus(text, kind) {
    els.status.textContent = text || '';
    els.status.setAttribute('data-state', kind || '');
    els.status.hidden = !text;
  }

  /* ---------------------------------------------------------------- */
  /* rendering                                                        */
  /* ---------------------------------------------------------------- */

  function renderLog(forceEnd) {
    /* A send, or a view whose transcript was just replaced, shows its end. Every other
       rerender leaves the scroll where the visitor put it, so an answer arriving while
       older messages are being read does not yank the view away. */
    var follow = forceEnd === true || atEnd();
    els.log.textContent = '';
    var hasTurns = history.length > 0;
    var editable = editCandidate();
    els.empty.hidden = hasTurns;
    history.slice(-LIMITS.renderMax).forEach(function (turn) {
      els.log.appendChild(renderTurn(turn, !!editable && turn === editable.question));
    });
    if (follow) scrollToEnd();
  }

  /* Only the newest question is editable, and only while the answer that belongs to it is the
     final turn: the store rewrites exactly that last pair, so nothing older can shift. */
  function editCandidate() {
    if (busy || !history.length) return null;
    var index = history.length - 1;
    while (index >= 0 && history[index].role !== 'user') index--;
    if (index < 0) return null;
    var question = history[index];
    if (!question.text) return null;
    var after = history.length - 1 - index;
    if (after > 1) return null;
    if (after === 1 && history[index + 1].role !== 'assistant') return null;
    return { question: question, reply: after === 1 ? history[index + 1] : null, index: index };
  }

  function renderTurn(turn, canEdit) {
    var wrap = doc.createElement('div');
    wrap.className = 'void-intelligence__turn void-intelligence__turn--' + turn.role;
    if (turn.state === 'pending') wrap.className += ' void-intelligence__turn--pending';
    if (turn.state === 'failed' && turn.role === 'assistant') wrap.className += ' void-intelligence__turn--failed';
    wrap.setAttribute('data-turn', turn.id);
    var who = doc.createElement('span');
    who.className = 'void-intelligence__who';
    who.textContent = turn.role === 'user' ? S('you') : S('assistant');
    wrap.appendChild(who);
    var body = doc.createElement('p');
    body.className = 'void-intelligence__text';
    body.setAttribute('dir', 'auto');
    /* A restored failure keeps only its stable code, so the sentence is rebuilt here on every
       render — which also keeps it correct across a language switch. */
    var text = turn.text || '';
    if (turn.state === 'failed') {
      if (turn.interrupted) text = turn.text || (turn.stoppedManually ? S('stopped') : S('interrupted'));
      else if (turn.errorCode) text = describeError(turn.errorCode, turn.errorData || {});
    }
    body.textContent = text;
    if (turn.state === 'pending') {
      var dots = doc.createElement('span');
      dots.className = 'void-intelligence__dots';
      dots.setAttribute('aria-hidden', 'true');
      dots.textContent = ' …';
      body.appendChild(dots);
    }
    wrap.appendChild(body);
    /* A stopped answer keeps whatever had arrived and gets a quiet marker under it; a reply
       cut off by a closed page keeps the longer sentence it always had. */
    if (turn.state === 'failed' && turn.interrupted && turn.stoppedManually && turn.text) {
      var stopped = doc.createElement('span');
      stopped.className = 'void-intelligence__stopped';
      stopped.textContent = S('stopped');
      wrap.appendChild(stopped);
    }
    if (turn.role === 'user' && canEdit) {
      var edit = doc.createElement('button');
      edit.type = 'button';
      edit.className = 'void-intelligence__edit';
      edit.textContent = S('edit');
      edit.setAttribute('aria-label', S('editLabel'));
      edit.addEventListener('click', beginEdit);
      wrap.appendChild(edit);
    }
    if (turn.role === 'assistant' && turn.recommendations && turn.recommendations.length) {
      wrap.appendChild(renderPicks(turn.recommendations));
    }
    if (turn.role === 'assistant' && turn.text && turn.state === 'done') {
      var copy = doc.createElement('button');
      copy.type = 'button';
      copy.className = 'void-intelligence__copy';
      copy.textContent = S('copy');
      copy.addEventListener('click', function () {
        copyText(turn.text).then(function (ok) {
          copy.textContent = ok ? S('copied') : S('unknown');
          setTimeout(function () { copy.textContent = S('copy'); }, 1600);
        });
      });
      wrap.appendChild(copy);
    }
    return wrap;
  }

  /* Metadata only, with an explicit next step. Nothing here starts audio: playback stays
     where it already lives, behind the visitor's own choice in the Golden Folder. */
  function renderPicks(items) {
    var box = doc.createElement('div');
    box.className = 'void-intelligence__picks-box';
    var label = doc.createElement('span');
    label.className = 'void-intelligence__picks-label';
    label.textContent = S('picks');
    box.appendChild(label);
    var ul = doc.createElement('ul');
    ul.className = 'void-intelligence__picks';
    items.slice(0, 6).forEach(function (pick) {
      if (!pick || typeof pick.id !== 'string' || !pick.id) return;
      var li = doc.createElement('li');
      li.className = 'void-intelligence__pick';
      var t = doc.createElement('span');
      t.className = 'void-intelligence__pick-title';
      t.setAttribute('dir', 'auto');
      t.textContent = (pick.title || pick.id) + (pick.artist ? ' — ' + pick.artist : '');
      var id = doc.createElement('span');
      id.className = 'void-intelligence__pick-id';
      id.textContent = pick.id;
      li.appendChild(t);
      li.appendChild(id);
      ul.appendChild(li);
    });
    box.appendChild(ul);
    return box;
  }

  /* The log is the only scroller: the head and the composer stay put while a long
     conversation grows between them. */
  function scrollToEnd() {
    els.log.scrollTop = els.log.scrollHeight;
  }

  function atEnd() {
    var el = els.log;
    return el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
  }

  function copyText(text) {
    if (global.navigator && global.navigator.clipboard && global.navigator.clipboard.writeText) {
      return global.navigator.clipboard.writeText(text).then(
        function () { return true; },
        function () { return legacyCopy(text); }
      );
    }
    return Promise.resolve(legacyCopy(text));
  }

  function legacyCopy(text) {
    try {
      var ta = doc.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      doc.body.appendChild(ta);
      ta.select();
      var ok = doc.execCommand('copy');
      doc.body.removeChild(ta);
      return !!ok;
    } catch (e) {
      return false;
    }
  }

  /* ---------------------------------------------------------------- */
  /* transport                                                        */
  /* ---------------------------------------------------------------- */

  function post(path, body, token, timeoutMs) {
    if (!global.fetch) return Promise.resolve({ network: true });
    var controller = typeof global.AbortController === 'function' ? new global.AbortController() : null;
    var timer = null;
    /* The newest call is the one Stop can reach. Its own controller is always the one that
       gets aborted, so a timeout or a stop can never cancel the call that replaced it. */
    var call = { controller: controller, aborted: false };
    activeCall = call;
    var headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    return new Promise(function (resolve) {
      if (controller) {
        timer = setTimeout(function () { try { controller.abort(); } catch (e) {} }, timeoutMs || LIMITS.requestMs);
      }
      global.fetch(CONFIG.base + path, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(body),
        signal: controller ? controller.signal : undefined,
        credentials: 'omit',
        mode: 'cors',
        cache: 'no-store',
        referrerPolicy: 'no-referrer'
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          return { status: res.status, data: data || {} };
        });
      }).then(resolve, function (err) {
        var aborted = !!(err && err.name === 'AbortError');
        /* A stop is not a timeout: the turn reports itself as interrupted, never as slow. */
        resolve({ network: true, timeout: aborted && !call.aborted, aborted: aborted && call.aborted });
      }).then(function () {
        if (timer) clearTimeout(timer);
        if (activeCall === call) activeCall = null;
      });
    });
  }

  /* The refresh path once the first session has aged out while no check is required. */
  function tokenlessSession() {
    return post('/v1/session', {}, '', LIMITS.sessionMs).then(function (res) {
      if (res.network) return { refused: 'network' };
      if (res.status === 403) return { refused: 'origin' };
      if (res.status === 400 && res.data && res.data.error === 'challenge_failed') {
        /* The setting was flipped while the panel sat open: learn that here, not by
           silently failing, and let the next call go through the widget. */
        verification = true;
        return { refused: 'retry' };
      }
      if (res.status !== 200 || !res.data || !res.data.ok || !res.data.token) return { refused: 'unavailable' };
      session.token = res.data.token;
      session.expiresAt = Number(res.data.expires_at) || 0;
      return { ok: true };
    });
  }

  function newSession() {
    if (verification === false) return tokenlessSession();
    return ensureReady().then(function (ok) {
      /* The request that discovered "no check needed" is the one that minted the session,
         so ask for a second one only when it has since aged out. */
      if (verification === false) return sessionUsable() ? { ok: true } : tokenlessSession();
      if (!ok || !challenge.token) return { refused: 'challenge' };
      return post('/v1/session', { token: challenge.token }, '', LIMITS.sessionMs).then(function (res) {
        if (res.network) return { refused: 'network' };
        if (res.status === 403) return { refused: 'origin' };
        if (res.status === 400 && res.data && res.data.error === 'challenge_failed') {
          /* Single-use: re-arm the widget and let the caller retry once. */
          resetChallenge();
          return ensureChallenge().then(function (again) {
            return again ? { refused: 'retry' } : { refused: 'challenge' };
          });
        }
        if (res.status !== 200 || !res.data || !res.data.ok || !res.data.token) return { refused: 'unavailable' };
        challenge.token = '';
        challenge.state = 'spent';
        session.token = res.data.token;
        session.expiresAt = Number(res.data.expires_at) || 0;
        return { ok: true };
      });
    });
  }

  /* Two seconds of margin, so a turn in flight cannot cross expiry. */
  function sessionUsable() {
    return !!session.token && session.expiresAt - 2 > Math.floor(Date.now() / 1000);
  }

  /* The last few turns only. The reply being written and any refused turn are left out, so
     the context the model sees is exactly the exchange the visitor can read. */
  function payload() {
    var out = [];
    history.filter(function (turn) { return turn.state === 'done'; })
      .slice(-LIMITS.historySend)
      .forEach(function (turn) { out.push({ role: turn.role, content: turn.text }); });
    if (!out.length || out[out.length - 1].role !== 'user') return null;
    return { messages: out, lang: lang };
  }

  function describeError(code, data) {
    if (code === 'rate_limited') return fill(S('rateLimited'), humanise(data && data.retry_after));
    if (code === 'capacity_reached') return S('capacity');
    if (code === 'service_disabled') return S('serviceDisabled');
    if (code === 'token_expired' || code === 'unauthorized') return S('expired');
    if (code === 'provider_failed') return S('providerFailed');
    if (code === 'provider_timeout') return S('timeout');
    if (code === 'message_too_long' || code === 'input_too_large' || code === 'too_many_messages') return S('tooLong');
    if (code === 'challenge_failed') return S('noTurnstile');
    return S('unknown');
  }

  /* ---------------------------------------------------------------- */
  /* device-local transcript                                          */
  /* ---------------------------------------------------------------- */

  /* A stored record is created only when a message is about to be sent, and a new
     conversation leaves every existing record in place. Nothing here is allowed to reject
     into the caller: a refused write must not stop the model call or the rendering. */
  function ensureConversation() {
    if (!storeReady()) return Promise.resolve('');
    if (activeId) return Promise.resolve(activeId);
    if (conversationCreating) return conversationCreating;
    conversationCreating = store.createConversation({}).then(function (res) {
      conversationCreating = null;
      if (!res || !res.ok || !res.conversation) return '';
      activeId = res.conversation.id;
      return Promise.resolve(store.setActiveConversationId(activeId)).then(
        function () { return activeId; },
        function () { return activeId; }
      );
    }, function () { conversationCreating = null; return ''; });
    return conversationCreating;
  }

  function savePair(question, reply, text) {
    if (!storeReady()) return;
    reply.saving = ensureConversation().then(function (conversationId) {
      if (!conversationId) return null;
      return store.appendTurnPair(conversationId, text).then(function (res) {
        if (!res || !res.ok) return null;
        question.recordId = res.user.id;
        reply.recordId = res.assistant.id;
        reply.conversationId = conversationId;
        return res;
      });
    }).catch(function () { return null; });
  }

  /* Exactly one write per final state: runAgain() reuses the same reply object for an
     automatic retry, and finish() may only end a turn that is still pending, so a session
     remint cannot mint a second record or a second update. */
  function persistReply(reply) {
    if (!storeReady() || !reply) return;
    var stamp = reply.state + '|' + (reply.text || '') + '|' + (reply.errorCode || '') + '|' + (reply.interrupted ? 'i' : '');
    if (reply.saved === stamp) return;
    reply.saved = stamp;
    var patch;
    if (reply.state === 'done') {
      patch = { status: 'done', text: reply.text, recommendations: reply.recommendations || [] };
    } else if (reply.interrupted) {
      /* The interrupted status already tells the next visit that no answer will arrive. */
      patch = { status: 'interrupted' };
    } else {
      patch = { status: 'failed', errorCode: reply.errorCode || 'unknown' };
    }
    /* The pair may still be in flight: the record id only exists once it lands, so the
       update waits for that write instead of dropping a fast answer. */
    Promise.resolve(reply.saving).then(function () {
      if (!reply.recordId) return null;
      return store.updateAssistant(reply.conversationId, reply.recordId, patch);
    }).catch(noop);
  }

  function restoredTurn(row) {
    var turn = {
      role: row.role === 'user' ? 'user' : 'assistant',
      text: row.role === 'user' ? row.content : '',
      state: 'done',
      id: (row.role === 'user' ? 'u' : 'a') + (turnId++),
      recordId: row.id
    };
    if (turn.role === 'assistant') {
      if (row.status === 'failed') {
        turn.state = 'failed';
        turn.errorCode = row.errorCode || 'unknown';
      } else if (row.status === 'interrupted' || row.status === 'pending') {
        turn.state = 'failed';
        turn.interrupted = true;
      } else {
        turn.text = row.content || '';
        turn.recommendations = Array.isArray(row.recommendations) ? row.recommendations : [];
      }
    }
    return turn;
  }

  /* Rows that a reload or a history pick may show: the newest stretch that still starts on
     the visitor's own line, so a trimmed transcript never opens in the middle of an answer. */
  function turnsFromRows(rows) {
    var start = Math.max(0, rows.length - LIMITS.historyKeep);
    while (start < rows.length && rows[start].role !== 'user') start++;
    var turns = [];
    var lastUser = null;
    for (var i = start; i < rows.length; i++) {
      var turn = restoredTurn(rows[i]);
      if (turn.role === 'user') lastUser = turn;
      else if (lastUser) turn.question = lastUser;
      turns.push(turn);
    }
    return turns;
  }

  /* A reply that was in flight when the page closed can never arrive: record it as
     interrupted, never as pending, and never send on its behalf. */
  function settleUnfinished(conversationId, rows) {
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].role === 'assistant' && rows[i].status === 'pending') {
        store.updateAssistant(conversationId, rows[i].id, { status: 'interrupted' });
      }
    }
  }

  function loadConversation(conversationId) {
    return store.getMessages(conversationId).then(function (rows) {
      if (!rows) rows = [];
      editState = null;
      history = rows.length ? turnsFromRows(rows) : [];
      renderLog(true);
      syncPresence();
      settleUnfinished(conversationId, rows);
      return rows.length > 0;
    });
  }

  /* Startup only: the panel stays closed, nothing is sent, and no retry is armed for a turn
     the previous page never finished. */
  function restore() {
    if (!storeReady()) return;
    var opened = typeof store.open === 'function' ? store.open() : Promise.resolve({ ok: true, mode: 'memory' });
    opened.then(function (result) {
      storeMode = result && result.mode === 'idb' ? 'idb' : 'memory';
      updateFootnote();
      if (historyOpen) loadHistory();
      if (promptsOpen) drawPrompts();
      if (storeMode !== 'idb') return '';
      return store.getActiveConversationId();
    }).then(function (id) {
      /* A message sent while the database was answering owns the conversation now, so the
         stored transcript must not be spliced into it. */
      if (!id || activeId || history.length) return null;
      activeId = id;
      return loadConversation(id);
    }).catch(noop);
  }

  /* ---------------------------------------------------------------- */
  /* saved conversations                                              */
  /* ---------------------------------------------------------------- */

  function fmtWhen(stamp) {
    var ms = Number(stamp) || 0;
    if (!ms) return '';
    try {
      return new Date(ms).toLocaleString(lang === 'fa' ? 'fa' : 'en', {
        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
      });
    } catch (e) { return ''; }
  }

  function closeHistoryView(focus) {
    if (!historyOpen) return;
    editingId = '';
    pendingDelete = null;
    if (els.historyConfirm) els.historyConfirm.hidden = true;
    historyOpen = false;
    dialog.removeAttribute('data-view');
    if (els.historyOpenBtn) {
      els.historyOpenBtn.setAttribute('aria-expanded', 'false');
    }
    if (focus !== false) focusSoft(els.input);
  }

  function openHistoryView() {
    if (!els.historySection) return;
    closePromptsView(false);
    historyOpen = true;
    dialog.setAttribute('data-view', 'history');
    if (els.historyOpenBtn) els.historyOpenBtn.setAttribute('aria-expanded', 'true');
    loadHistory();
    focusSoft(els.historyBack);
  }

  function loadHistory() {
    if (!els.historyList || historyBusy) return;
    historyBusy = true;
    function settle() { historyBusy = false; }
    if (!storeReady()) {
      lastList = [];
      drawHistory();
      settle();
      return;
    }
    store.listConversations().then(function (items) {
      lastList = items || [];
      drawHistory();
      settle();
    }, function () {
      lastList = [];
      drawHistory();
      settle();
    });
  }

  function drawHistory() {
    if (!els.historyList) return;
    cancelRename = null;
    els.historyList.textContent = '';
    var empty = lastList.length === 0;
    els.historyEmpty.hidden = !empty;
    els.historyEmpty.textContent = S('historyEmpty');
    els.historyDeleteAll.hidden = empty || !storeReady();
    els.historyDeleteAll.disabled = !storeReady();
    els.historyDeleteAll.textContent = S('historyDeleteAll');
    var note = '';
    if (!storeReady()) note = S('historyUnavailable');
    else if (storeMode !== 'idb') note = S('historyMemory');
    els.historyNote.textContent = note;
    els.historyNote.hidden = !note;
    drawConfirm();
    lastList.forEach(function (item) { els.historyList.appendChild(renderHistoryItem(item)); });
    if (editingId) {
      var field = els.historyList.querySelector('.void-intelligence__history-input');
      if (field) { focusSoft(field); try { field.select(); } catch (e) {} }
    }
  }

  function drawConfirm() {
    if (!els.historyConfirm) return;
    if (!pendingDelete || !storeReady()) {
      els.historyConfirm.hidden = true;
      return;
    }
    els.historyConfirmText.textContent = pendingDelete.type === 'all'
      ? S('historyDeleteAllConfirm')
      : fill(S('historyDeleteOneConfirm'), pendingDelete.title || S('historyUntitled'));
    els.historyConfirm.hidden = false;
  }

  function renderHistoryItem(item) {
    var li = doc.createElement('li');
    li.className = 'void-intelligence__history-item';
    li.setAttribute('data-id', item.id);
    if (item.id === activeId) li.setAttribute('aria-current', 'true');

    if (editingId === item.id) {
      var field = doc.createElement('input');
      field.type = 'text';
      field.className = 'void-intelligence__history-input';
      field.setAttribute('dir', 'auto');
      field.setAttribute('maxlength', '80');
      field.setAttribute('aria-label', S('historyRename'));
      field.value = item.title || '';
      var doneFlag = false;
      function closeEdit(save) {
        if (doneFlag) return;
        doneFlag = true;
        var next = field.value;
        editingId = '';
        cancelRename = null;
        if (!save) { drawHistory(); return; }
        commitRename(item, next);
      }
      /* The global Escape handler needs a cancel that marks the field before the list is
         rebuilt, so the field's blur cannot turn the same Escape into a commit. */
      cancelRename = function () { closeEdit(false); };
      field.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); closeEdit(true); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeEdit(false); }
      });
      field.addEventListener('blur', function () { closeEdit(true); });
      li.appendChild(field);
      return li;
    }

    var pick = doc.createElement('button');
    pick.type = 'button';
    pick.className = 'void-intelligence__history-pick';
    pick.disabled = busy || !storeReady();
    pick.addEventListener('click', function () { chooseConversation(item.id); });
    var name = doc.createElement('span');
    name.className = 'void-intelligence__history-name';
    name.setAttribute('dir', 'auto');
    name.textContent = item.title || S('historyUntitled');
    var when = doc.createElement('span');
    when.className = 'void-intelligence__history-time';
    when.textContent = fmtWhen(item.updatedAt || item.createdAt);
    pick.appendChild(name);
    pick.appendChild(when);
    li.appendChild(pick);

    var tools = doc.createElement('div');
    tools.className = 'void-intelligence__history-tools';
    var rename = doc.createElement('button');
    rename.type = 'button';
    rename.className = 'void-intelligence__history-rename';
    rename.setAttribute('title', S('historyRename'));
    rename.setAttribute('aria-label', S('historyRename') + ': ' + name.textContent);
    rename.textContent = '\u270E';
    rename.addEventListener('click', function () {
      pendingDelete = null;
      editingId = item.id;
      drawHistory();
    });
    var remove = doc.createElement('button');
    remove.type = 'button';
    remove.className = 'void-intelligence__history-remove';
    remove.setAttribute('title', S('historyRemove'));
    remove.setAttribute('aria-label', S('historyRemove') + ': ' + name.textContent);
    remove.textContent = '\u00D7';
    remove.addEventListener('click', function () {
      editingId = '';
      pendingDelete = { type: 'one', id: item.id, title: item.title || '' };
      drawHistory();
      focusSoft(els.historyConfirmDelete);
    });
    tools.appendChild(rename);
    tools.appendChild(remove);
    li.appendChild(tools);
    return li;
  }

  function commitRename(item, value) {
    var title = String(value === undefined || value === null ? '' : value).replace(/^\s+|\s+$/g, '').slice(0, 80);
    if (!storeReady() || !title || title === (item.title || '')) { drawHistory(); return; }
    store.renameConversation(item.id, title).then(function (res) {
      if (res && res.ok) loadHistory();
      else drawHistory();
    }, function () { drawHistory(); });
  }

  function chooseConversation(id) {
    if (!storeReady() || busy || historyBusy) return;
    if (id === activeId) { closeHistoryView(); return; }
    historyBusy = true;
    store.setActiveConversationId(id).then(function (res) {
      if (!res || !res.ok) { historyBusy = false; drawHistory(); return; }
      activeId = id;
      return loadConversation(id).then(function () {
        historyBusy = false;
        closeHistoryView();
      }, function () {
        historyBusy = false;
        closeHistoryView();
      });
    }, function () {
      historyBusy = false;
      drawHistory();
    });
  }

  function runDelete() {
    if (!pendingDelete || !storeReady()) return;
    var job = pendingDelete;
    pendingDelete = null;
    if (els.historyConfirm) els.historyConfirm.hidden = true;
    historyBusy = true;
    function settle() { historyBusy = false; loadHistory(); }
    function failed() { historyBusy = false; drawHistory(); }
    if (job.type === 'all') {
      store.deleteAllConversations().then(function () {
        activeId = '';
        history = [];
        editState = null;
        renderLog();
        syncPresence();
        settle();
      }, failed);
      return;
    }
    store.deleteConversation(job.id).then(function () {
      if (job.id === activeId) {
        activeId = '';
        history = [];
        editState = null;
        renderLog();
        syncPresence();
      }
      settle();
    }, failed);
  }

  function startNewConversation() {
    history = [];
    retryText = '';
    queuedText = '';
    composing = false;
    /* A new conversation abandons the draft, not the saved history: the composer empties and
       shrinks, an in-progress edit is dropped, and nothing is sent on the visitor's behalf. */
    editState = null;
    els.input.value = '';
    compactComposer();
    count();
    /* New conversation is not a delete: every stored conversation stays, this page simply
       stops pointing at one and the next send lazily writes a fresh record. */
    activeId = '';
    conversationCreating = null;
    if (storeReady()) {
      try { Promise.resolve(store.setActiveConversationId('')).catch(noop); } catch (e) {}
    }
    resetChallenge();
    showNotice('', false);
    labelSend();
    renderLog();
    setStatus(S('cleared'), 'idle');
    syncPresence();
    setTimeout(function () { if (els.status.textContent === S('cleared')) setStatus('', ''); }, 1800);
  }

  function paintHistoryText() {
    if (!els.historySection) return;
    els.historyOpenBtn.setAttribute('aria-label', S('history'));
    els.historyOpenBtn.setAttribute('title', S('history'));
    els.historyOpenBtn.disabled = !storeReady();
    els.historyBack.setAttribute('aria-label', S('historyBack'));
    els.historyBack.setAttribute('title', S('historyBack'));
    els.historyTitle.textContent = S('history');
    els.historyNew.textContent = S('historyNew');
    els.historyNew.setAttribute('title', S('historyNew'));
    els.historyCancel.textContent = S('historyCancel');
    els.historyConfirmDelete.textContent = S('historyConfirmDelete');
    els.historyDeleteAll.textContent = S('historyDeleteAll');
    if (historyOpen) { editingId = ''; loadHistory(); }
  }

  /* ---------------------------------------------------------------- */
  /* prompt library                                                   */
  /* ---------------------------------------------------------------- */

  function closePromptsView(focus) {
    if (!promptsOpen) return;
    promptsOpen = false;
    promptFormOpen = false;
    promptEditingId = '';
    pendingPromptDelete = null;
    if (els.promptsSection) els.promptsSection.classList.remove('is-editing');
    if (els.promptsForm) els.promptsForm.hidden = true;
    if (els.promptsConfirm) els.promptsConfirm.hidden = true;
    if (els.promptsNew) els.promptsNew.hidden = false;
    if (els.promptsTitle) els.promptsTitle.textContent = S('prompts');
    if (els.promptsOpenBtn) els.promptsOpenBtn.setAttribute('aria-expanded', 'false');
    if (dialog.getAttribute('data-view') === 'prompts') dialog.removeAttribute('data-view');
    if (focus !== false) focusSoft(els.input);
  }

  function openPromptsView() {
    if (!els.promptsSection) return;
    closeHistoryView(false);
    closePromptsView(false);
    promptsOpen = true;
    promptFilter = 'all';
    promptQuery = '';
    if (els.promptsSearch) els.promptsSearch.value = '';
    dialog.setAttribute('data-view', 'prompts');
    if (els.promptsOpenBtn) els.promptsOpenBtn.setAttribute('aria-expanded', 'true');
    els.promptsTitle.textContent = S('prompts');
    loadPrompts();
    focusSoft(els.promptsSearch);
  }

  function loadPrompts() {
    if (!els.promptsList || promptsBusy) return;
    promptsBusy = true;
    if (!promptsReady()) {
      promptList = [];
      promptsBusy = false;
      drawPrompts();
      return;
    }
    store.listPrompts().then(function (items) {
      promptsBusy = false;
      promptList = items || [];
      drawPrompts();
    }, function () {
      promptsBusy = false;
      promptList = [];
      drawPrompts();
    });
  }

  function visiblePrompts() {
    var query = String(promptQuery || '').replace(/^\s+|\s+$/g, '');
    return promptList.filter(function (item) {
      if (promptFilter === 'favorites') {
        if (!item.favorite) return false;
      } else if (promptFilter !== 'all' && item.category !== promptFilter) {
        return false;
      }
      if (!query) return true;
      return promptMatches(query, item.title) || promptMatches(query, item.text);
    });
  }

  function drawPrompts() {
    if (!els.promptsList) return;
    var ready = promptsReady();
    if (els.promptsOpenBtn) els.promptsOpenBtn.disabled = !ready;
    if (els.promptsNew) els.promptsNew.disabled = !ready;
    if (els.promptsSearch) els.promptsSearch.disabled = !ready;
    var note = '';
    if (!ready) note = S('promptsUnavailable');
    else if (storeMode !== 'idb') note = S('promptsMemory');
    els.promptsNote.textContent = note;
    els.promptsNote.hidden = !note;
    drawPromptChips();
    els.promptsList.textContent = '';
    var list = ready ? visiblePrompts() : [];
    var message = '';
    if (ready && !promptList.length) message = S('promptsEmpty');
    else if (ready && !list.length) message = S('promptsNoMatch');
    els.promptsEmpty.textContent = message;
    els.promptsEmpty.hidden = !message;
    for (var i = 0; i < list.length; i++) els.promptsList.appendChild(renderPromptItem(list[i]));
    drawPromptConfirm();
  }

  function drawPromptChips() {
    if (!els.promptsFilters) return;
    els.promptsFilters.textContent = '';
    appendPromptChip('all', S('promptAll'));
    appendPromptChip('favorites', S('promptFavorites'));
    for (var i = 0; i < PROMPT_CATEGORIES.length; i++) {
      appendPromptChip(PROMPT_CATEGORIES[i].id, S(PROMPT_CATEGORIES[i].key));
    }
  }

  function appendPromptChip(value, label) {
    var chip = doc.createElement('button');
    chip.type = 'button';
    chip.className = 'void-intelligence__prompts-chip';
    chip.setAttribute('data-filter', value);
    chip.setAttribute('aria-pressed', promptFilter === value ? 'true' : 'false');
    chip.disabled = !promptsReady();
    chip.textContent = label;
    chip.addEventListener('click', function () {
      promptFilter = value;
      drawPrompts();
    });
    els.promptsFilters.appendChild(chip);
  }

  function drawPromptConfirm() {
    if (!els.promptsConfirm) return;
    if (!pendingPromptDelete || !promptsReady()) {
      els.promptsConfirm.hidden = true;
      return;
    }
    els.promptsConfirmText.textContent = fill(
      S('promptDeleteConfirm'),
      pendingPromptDelete.title || S('promptUntitled')
    );
    els.promptsConfirm.hidden = false;
  }

  function renderPromptItem(item) {
    var title = item.title || S('promptUntitled');
    var li = doc.createElement('li');
    li.className = 'void-intelligence__prompts-item';
    li.setAttribute('data-id', item.id);
    if (item.favorite) li.setAttribute('data-favorite', 'true');

    var main = doc.createElement('div');
    main.className = 'void-intelligence__prompts-main';

    var star = doc.createElement('button');
    star.type = 'button';
    star.className = 'void-intelligence__prompts-star';
    star.setAttribute('aria-pressed', item.favorite ? 'true' : 'false');
    star.setAttribute('title', item.favorite ? S('promptUnstar') : S('promptStar'));
    star.setAttribute('aria-label', (item.favorite ? S('promptUnstar') : S('promptStar')) + ': ' + title);
    star.textContent = item.favorite ? '\u2605' : '\u2606';
    star.addEventListener('click', function () { togglePromptFavorite(item); });

    var body = doc.createElement('div');
    body.className = 'void-intelligence__prompts-body';
    var name = doc.createElement('span');
    name.className = 'void-intelligence__prompts-item-title';
    name.setAttribute('dir', 'auto');
    name.textContent = title;
    var meta = doc.createElement('span');
    meta.className = 'void-intelligence__prompts-meta';
    var cat = doc.createElement('span');
    cat.className = 'void-intelligence__prompts-cat';
    cat.textContent = promptCategoryLabel(item.category);
    var when = doc.createElement('span');
    when.className = 'void-intelligence__prompts-time';
    when.textContent = fmtWhen(item.updatedAt || item.createdAt);
    meta.appendChild(cat);
    meta.appendChild(when);
    /* The full text lives in the record, not in the row: a long body is clipped by CSS, and
       the preview slice keeps the list light even at the 300-prompt ceiling. */
    var preview = item.text.length > 400 ? item.text.slice(0, 400) + '\u2026' : item.text;
    var text = doc.createElement('p');
    text.className = 'void-intelligence__prompts-preview';
    text.setAttribute('dir', 'auto');
    text.textContent = preview;
    body.appendChild(name);
    body.appendChild(meta);
    body.appendChild(text);
    main.appendChild(star);
    main.appendChild(body);

    var actions = doc.createElement('div');
    actions.className = 'void-intelligence__prompts-actions';
    var use = doc.createElement('button');
    use.type = 'button';
    use.className = 'void-intelligence__prompts-use';
    use.textContent = S('promptUse');
    use.setAttribute('aria-label', fill(S('promptUseLabel'), title));
    use.addEventListener('click', function () { insertPrompt(item); });
    var copy = doc.createElement('button');
    copy.type = 'button';
    copy.className = 'void-intelligence__prompts-copy';
    copy.textContent = S('promptCopy');
    copy.setAttribute('aria-label', S('promptCopy') + ': ' + title);
    copy.addEventListener('click', function () { copyPrompt(item, copy); });
    var edit = doc.createElement('button');
    edit.type = 'button';
    edit.className = 'void-intelligence__prompts-edit';
    edit.setAttribute('title', S('promptEdit'));
    edit.setAttribute('aria-label', S('promptEdit') + ': ' + title);
    edit.textContent = '\u270E';
    edit.addEventListener('click', function () { startPromptForm(item); });
    var remove = doc.createElement('button');
    remove.type = 'button';
    remove.className = 'void-intelligence__prompts-remove';
    remove.setAttribute('title', S('promptRemove'));
    remove.setAttribute('aria-label', S('promptRemove') + ': ' + title);
    remove.textContent = '\u00D7';
    remove.addEventListener('click', function () {
      pendingPromptDelete = { id: item.id, title: title };
      drawPrompts();
      focusSoft(els.promptsConfirmDelete);
    });
    actions.appendChild(use);
    actions.appendChild(copy);
    actions.appendChild(edit);
    actions.appendChild(remove);

    li.appendChild(main);
    li.appendChild(actions);
    return li;
  }

  function drawCategoryOptions(selected) {
    if (!els.promptsCategory) return;
    var keep = selected || els.promptsCategory.value || 'general';
    els.promptsCategory.textContent = '';
    for (var i = 0; i < PROMPT_CATEGORIES.length; i++) {
      var option = doc.createElement('option');
      option.value = PROMPT_CATEGORIES[i].id;
      option.textContent = S(PROMPT_CATEGORIES[i].key);
      els.promptsCategory.appendChild(option);
    }
    els.promptsCategory.value = keep;
    if (els.promptsCategory.value !== keep) els.promptsCategory.value = 'general';
  }

  function startPromptForm(record) {
    if (!promptsReady() || !els.promptsForm) return;
    pendingPromptDelete = null;
    if (els.promptsConfirm) els.promptsConfirm.hidden = true;
    promptFormOpen = true;
    promptEditingId = record ? record.id : '';
    els.promptsSection.classList.add('is-editing');
    els.promptsForm.hidden = false;
    els.promptsNew.hidden = true;
    els.promptsTitle.textContent = S(record ? 'promptFormEdit' : 'promptFormNew');
    els.promptsName.value = record ? record.title : '';
    els.promptsText.value = record ? record.text : '';
    drawCategoryOptions(record ? record.category : 'general');
    els.promptsFormNote.textContent = '';
    els.promptsFormNote.hidden = true;
    els.promptsFormSave.disabled = false;
    focusSoft(els.promptsName);
  }

  function closePromptForm() {
    if (!promptFormOpen) return;
    promptFormOpen = false;
    promptEditingId = '';
    els.promptsSection.classList.remove('is-editing');
    els.promptsForm.hidden = true;
    els.promptsNew.hidden = false;
    els.promptsTitle.textContent = S('prompts');
    els.promptsFormNote.textContent = '';
    els.promptsFormNote.hidden = true;
    focusSoft(els.promptsSearch);
  }

  function showPromptFormNote(text) {
    els.promptsFormNote.textContent = text;
    els.promptsFormNote.hidden = !text;
  }

  function savePromptForm() {
    if (!promptsReady() || !promptFormOpen) return;
    var title = String(els.promptsName.value || '').replace(/^\s+|\s+$/g, '').slice(0, 80);
    var body = String(els.promptsText.value || '').replace(/\r\n?/g, '\n');
    if (!title || !body.replace(/\s/g, '')) {
      showPromptFormNote(S('promptRequired'));
      focusSoft(title ? els.promptsText : els.promptsName);
      return;
    }
    var category = els.promptsCategory.value || 'general';
    var editing = promptEditingId;
    var pending = editing
      ? store.updatePrompt(editing, { title: title, text: body, category: category })
      : store.createPrompt({ title: title, text: body, category: category });
    els.promptsFormSave.disabled = true;
    pending.then(function (res) {
      els.promptsFormSave.disabled = false;
      if (!res || !res.ok) {
        var reason = res && res.error === 'prompt_limit' ? S('promptLimit')
          : res && res.error === 'invalid_prompt' ? S('promptRequired')
          : S('promptSaveFailed');
        showPromptFormNote(reason);
        return;
      }
      closePromptForm();
      loadPrompts();
    }, function () {
      els.promptsFormSave.disabled = false;
      showPromptFormNote(S('promptSaveFailed'));
    });
  }

  function togglePromptFavorite(item) {
    if (!promptsReady() || promptsBusy) return;
    promptsBusy = true;
    store.updatePrompt(item.id, { favorite: !item.favorite }).then(function (res) {
      promptsBusy = false;
      if (res && res.ok) loadPrompts();
      else drawPrompts();
    }, function () {
      promptsBusy = false;
      drawPrompts();
    });
  }

  function copyPrompt(item, button) {
    copyText(item.text).then(function (ok) {
      button.textContent = ok ? S('promptCopied') : S('promptCopyFailed');
      setTimeout(function () { button.textContent = S('promptCopy'); }, 1600);
    });
  }

  /* Insertion is a composer edit, never a send: the text lands at the caret, the view closes,
     and the visitor's own Send remains the only way anything leaves the page. */
  function insertPrompt(item) {
    var el = els.input;
    if (!el) return;
    var value = String(el.value || '');
    var start = typeof el.selectionStart === 'number' ? el.selectionStart : value.length;
    var end = typeof el.selectionEnd === 'number' ? el.selectionEnd : start;
    if (start > value.length) start = value.length;
    if (end > value.length) end = start;
    var next = value.slice(0, start) + item.text + value.slice(end);
    var trimmed = next.length > LIMITS.maxChars;
    if (trimmed) next = next.slice(0, LIMITS.maxChars);
    el.value = next;
    var caret = Math.min(next.length, start + item.text.length);
    closePromptsView(false);
    try { el.setSelectionRange(caret, caret); } catch (e) {}
    if (retryText) { retryText = ''; labelSend(); }
    grow();
    count();
    composing = true;
    syncPresence();
    focusSoft(el);
    if (trimmed) showNotice(S('promptTrimmed'), false);
  }

  function runPromptDelete() {
    if (!pendingPromptDelete || !promptsReady()) return;
    var job = pendingPromptDelete;
    pendingPromptDelete = null;
    if (els.promptsConfirm) els.promptsConfirm.hidden = true;
    promptsBusy = true;
    store.deletePrompt(job.id).then(function () {
      promptsBusy = false;
      loadPrompts();
    }, function () {
      promptsBusy = false;
      drawPrompts();
    });
  }

  function paintPromptsText() {
    if (!els.promptsSection) return;
    els.promptsOpenBtn.setAttribute('aria-label', S('prompts'));
    els.promptsOpenBtn.setAttribute('title', S('prompts'));
    els.promptsOpenBtn.disabled = !promptsReady();
    els.promptsBack.setAttribute('aria-label', S('promptsBack'));
    els.promptsBack.setAttribute('title', S('promptsBack'));
    els.promptsTitle.textContent = promptFormOpen
      ? S(promptEditingId ? 'promptFormEdit' : 'promptFormNew')
      : S('prompts');
    els.promptsNew.textContent = S('promptsNew');
    els.promptsNew.setAttribute('title', S('promptsNew'));
    els.promptsSearch.setAttribute('placeholder', S('promptsSearchPlaceholder'));
    els.promptsSearch.setAttribute('aria-label', S('promptsSearch'));
    els.promptsFilters.setAttribute('aria-label', S('promptsFilterLabel'));
    els.promptsName.setAttribute('placeholder', S('promptTitle'));
    els.promptsText.setAttribute('placeholder', S('promptText'));
    els.promptsNameLabel.textContent = S('promptTitle');
    els.promptsCategoryLabel.textContent = S('promptCategory');
    els.promptsTextLabel.textContent = S('promptText');
    els.promptsCancel.textContent = S('promptCancel');
    els.promptsConfirmDelete.textContent = S('promptDelete');
    els.promptsFormCancel.textContent = S('promptCancel');
    els.promptsFormSave.textContent = S('promptSave');
    drawCategoryOptions(els.promptsCategory.value || 'general');
    if (promptsOpen) drawPrompts();
  }

  /* ---------------------------------------------------------------- */
  /* settings gateway and backup                                      */
  /* ---------------------------------------------------------------- */

  function setManageStatus(text) {
    if (!els.manageStatus) return;
    els.manageStatus.textContent = text || '';
    els.manageStatus.hidden = !text;
  }

  function setManageButtons() {
    var off = manageBusy || !backupReady();
    els.manageExportHistory.disabled = off;
    els.manageImportHistory.disabled = off;
    els.manageExportPrompts.disabled = off;
    els.manageImportPrompts.disabled = off;
    els.manageHistoryOpen.disabled = !storeReady();
    els.managePromptsOpen.disabled = !promptsReady();
    els.manageRestore.disabled = manageBusy;
    els.manageConfirmReplace.disabled = manageBusy;
  }

  function resetManageState() {
    managePending = null;
    manageConfirming = false;
    manageImportKind = '';
    if (els.managePreview) els.managePreview.hidden = true;
    if (els.manageConfirm) els.manageConfirm.hidden = true;
    setManageStatus('');
    var i;
    for (i = 0; i < els.manageModeInputs.length; i++) {
      els.manageModeInputs[i].checked = els.manageModeInputs[i].value === 'merge';
    }
    setManageButtons();
  }

  function manageMode() {
    var i;
    for (i = 0; i < els.manageModeInputs.length; i++) {
      if (els.manageModeInputs[i].checked) return els.manageModeInputs[i].value;
    }
    return 'merge';
  }

  function previewTextFor(kind, counts) {
    if (kind === 'prompts') {
      return counts.prompts
        ? fillCounts(S('backupPreviewPrompts'), counts.prompts, 0)
        : S('backupPreviewPromptsEmpty');
    }
    return counts.conversations
      ? fillCounts(S('backupPreviewHistory'), counts.conversations, counts.messages)
      : S('backupPreviewHistoryEmpty');
  }

  function updateManageModeText() {
    var replace = manageMode() === 'replace';
    var prompts = managePending && managePending.kind === 'prompts';
    els.manageModeTexts[0].textContent = S('backupMerge');
    els.manageModeTexts[1].textContent = S('backupReplace');
    els.manageModeNote.textContent = S(
      prompts
        ? (replace ? 'backupReplacePrompts' : 'backupMergePrompts')
        : (replace ? 'backupReplaceHistory' : 'backupMergeHistory')
    );
  }

  function paintManageText() {
    if (!els.manage) return;
    els.gear.setAttribute('aria-label', S('manageOpen'));
    els.gear.setAttribute('title', S('manageOpen'));
    els.manageTitle.textContent = S('manage');
    els.manageClose.setAttribute('aria-label', S('manageClose'));
    els.manageClose.setAttribute('title', S('manageClose'));
    els.manageHistoryHeading.textContent = S('history');
    els.manageHistoryNote.textContent = S('manageHistoryNote');
    els.manageHistoryOpen.textContent = S('manageHistoryOpen');
    els.managePromptsHeading.textContent = S('prompts');
    els.managePromptsNote.textContent = S('managePromptsNote');
    els.managePromptsOpen.textContent = S('managePromptsOpen');
    els.manageBackupHeading.textContent = S('manageBackup');
    els.manageBackupNote.textContent = S('manageBackupNote');
    els.manageMemory.textContent = S('backupMemory');
    els.manageMemory.hidden = storeMode === 'idb';
    els.manageExportHistory.textContent = S('manageExportHistory');
    els.manageImportHistory.textContent = S('manageImportHistory');
    els.manageExportPrompts.textContent = S('manageExportPrompts');
    els.manageImportPrompts.textContent = S('manageImportPrompts');
    els.manageModesLabel.textContent = S('backupModeLabel');
    els.manageModeTexts[0].textContent = S('backupMerge');
    els.manageModeTexts[1].textContent = S('backupReplace');
    els.manageCancel.textContent = S('backupCancel');
    els.manageRestore.textContent = S('backupRestore');
    els.manageConfirmCancel.textContent = S('backupCancel');
    els.manageConfirmReplace.textContent = S('backupConfirmReplace');
    if (managePending) {
      els.managePreviewText.textContent = previewTextFor(managePending.kind, managePending.counts);
      updateManageModeText();
      els.manageConfirmText.textContent = S(
        managePending.kind === 'prompts' ? 'backupConfirmPrompts' : 'backupConfirmHistory'
      );
    } else {
      updateManageModeText();
    }
    setManageButtons();
  }

  function openManage() {
    if (!els.manage) return;
    resetManageState();
    paintManageText();
    if (!els.manage.open) {
      try { els.manage.showModal(); } catch (e) { els.manage.setAttribute('open', ''); }
    }
    els.gear.setAttribute('aria-expanded', 'true');
    focusSoft(els.manageHistoryOpen);
  }

  function closeManage(focus) {
    els.gear.setAttribute('aria-expanded', 'false');
    if (!els.manage || !els.manage.open) return;
    resetManageState();
    try { els.manage.close(); } catch (e) { els.manage.removeAttribute('open'); }
    if (focus !== false) focusSoft(els.gear);
  }

  function cancelManagePreview() {
    managePending = null;
    manageConfirming = false;
    els.managePreview.hidden = true;
    els.manageConfirm.hidden = true;
    setManageStatus('');
    var kind = manageImportKind;
    focusSoft(kind === 'prompts' ? els.manageImportPrompts : els.manageImportHistory);
  }

  function cancelManageConfirm() {
    if (!manageConfirming) return;
    manageConfirming = false;
    els.manageConfirm.hidden = true;
    els.managePreview.hidden = !managePending;
    focusSoft(els.manageRestore);
  }

  /* Confirm first, then the preview, then the gateway itself. */
  function manageEscape() {
    if (manageBusy) return;
    if (manageConfirming) { cancelManageConfirm(); return; }
    if (managePending) { cancelManagePreview(); return; }
    closeManage();
  }

  function onManageCancel(e) {
    e.preventDefault();
    e.stopPropagation();
    manageEscape();
  }

  function manageErrorKey(res) {
    var error = res && res.error;
    if (error === 'history_limit' || error === 'prompt_limit') return 'backupLimit';
    if (error === 'storage_failed') return 'backupStorageFailed';
    return 'backupInvalid';
  }

  function backupFileName(base) {
    var date = new Date();
    function pad(n) { return (n < 10 ? '0' : '') + n; }
    return 'void-' + base + '-' + date.getFullYear() + pad(date.getMonth() + 1) + pad(date.getDate()) +
      '-' + pad(date.getHours()) + pad(date.getMinutes()) + '.json';
  }

  function downloadBackup(payload, name) {
    var blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    var url = global.URL.createObjectURL(blob);
    var link = doc.createElement('a');
    link.href = url;
    link.download = name;
    doc.body.appendChild(link);
    link.click();
    doc.body.removeChild(link);
    setTimeout(function () { try { global.URL.revokeObjectURL(url); } catch (e) {} }, 1000);
  }

  function exportHistoryBackup() {
    if (!backupReady() || manageBusy) { setManageStatus(S('backupUnavailable')); return; }
    manageBusy = true;
    setManageButtons();
    setManageStatus('');
    store.exportHistory().then(function (res) {
      manageBusy = false;
      setManageButtons();
      if (!res || !res.ok) { setManageStatus(S('backupStorageFailed')); return; }
      downloadBackup({
        format: BACKUP_HISTORY_FORMAT,
        version: BACKUP_VERSION,
        exportedAt: Date.now(),
        conversations: res.conversations,
        messages: res.messages
      }, backupFileName('history'));
      setManageStatus(fillCounts(S('backupExportHistoryDone'), res.conversations.length, res.messages.length));
    }, function () {
      manageBusy = false;
      setManageButtons();
      setManageStatus(S('backupStorageFailed'));
    });
  }

  function exportPromptsBackup() {
    if (!backupReady() || manageBusy) { setManageStatus(S('backupUnavailable')); return; }
    manageBusy = true;
    setManageButtons();
    setManageStatus('');
    store.exportPrompts().then(function (res) {
      manageBusy = false;
      setManageButtons();
      if (!res || !res.ok) { setManageStatus(S('backupStorageFailed')); return; }
      downloadBackup({
        format: BACKUP_PROMPTS_FORMAT,
        version: BACKUP_VERSION,
        exportedAt: Date.now(),
        prompts: res.prompts
      }, backupFileName('prompts'));
      setManageStatus(fillCounts(S('backupExportPromptsDone'), res.prompts.length, 0));
    }, function () {
      manageBusy = false;
      setManageButtons();
      setManageStatus(S('backupStorageFailed'));
    });
  }

  function pickBackup(kind) {
    if (!backupReady() || manageBusy) { setManageStatus(S('backupUnavailable')); return; }
    manageImportKind = kind;
    managePending = null;
    manageConfirming = false;
    els.managePreview.hidden = true;
    els.manageConfirm.hidden = true;
    setManageStatus('');
    try { els.manageFile.click(); } catch (e) { setManageStatus(S('backupUnavailable')); }
  }

  /* The envelope is judged before any record is looked at, and the store then validates
     every record before the preview can appear. Nothing is written until Restore. */
  function envelopeError(kind, payload) {
    if (!payload || typeof payload !== 'object' || Object.prototype.toString.call(payload) === '[object Array]') {
      return 'backupInvalid';
    }
    if (payload.format !== (kind === 'prompts' ? BACKUP_PROMPTS_FORMAT : BACKUP_HISTORY_FORMAT)) {
      return 'backupInvalid';
    }
    if (typeof payload.version !== 'number' || payload.version !== Math.floor(payload.version) ||
        payload.version < 1) return 'backupInvalid';
    if (payload.version > BACKUP_VERSION) return 'backupVersion';
    if (typeof payload.exportedAt !== 'number' || !isFinite(payload.exportedAt)) return 'backupInvalid';
    if (kind === 'prompts') return Array.isArray(payload.prompts) ? '' : 'backupInvalid';
    return Array.isArray(payload.conversations) && Array.isArray(payload.messages) ? '' : 'backupInvalid';
  }

  function showBackupPreview(kind, payload, counts) {
    managePending = { kind: kind, payload: payload, counts: counts };
    manageConfirming = false;
    els.manageConfirm.hidden = true;
    els.managePreviewText.textContent = previewTextFor(kind, counts);
    els.manageModeInputs[0].checked = true;
    els.manageModeInputs[1].checked = false;
    updateManageModeText();
    els.managePreview.hidden = false;
    setManageStatus('');
    try { els.manageModeInputs[0].focus(); } catch (e) { focusSoft(els.manageModeInputs[0]); }
  }

  function inspectBackup(kind, payload) {
    var bad = envelopeError(kind, payload);
    if (bad) { setManageStatus(S(bad)); return; }
    setManageStatus(S('backupReading'));
    var check;
    try {
      check = kind === 'prompts' ? store.inspectPrompts(payload) : store.inspectHistory(payload);
    } catch (e) {
      setManageStatus(S('backupInvalid'));
      return;
    }
    Promise.resolve(check).then(function (res) {
      if (!res || !res.ok) { setManageStatus(S(manageErrorKey(res))); return; }
      showBackupPreview(kind, payload, res);
    }, function () {
      setManageStatus(S('backupInvalid'));
    });
  }

  function onManageFile() {
    var file = els.manageFile.files && els.manageFile.files[0];
    try { els.manageFile.value = ''; } catch (e) {}
    if (!file || !manageImportKind) return;
    var kind = manageImportKind;
    if (file.size > BACKUP_MAX_BYTES) { setManageStatus(S('backupTooLarge')); return; }
    setManageStatus(S('backupReading'));
    var reader = new FileReader();
    reader.onerror = function () { setManageStatus(S('backupReadFailed')); };
    reader.onload = function () {
      var payload;
      try { payload = JSON.parse(String(reader.result)); } catch (e) {
        setManageStatus(S('backupInvalid'));
        return;
      }
      inspectBackup(kind, payload);
    };
    try { reader.readAsText(file); } catch (e) { setManageStatus(S('backupReadFailed')); }
  }

  function runManageImport(mode) {
    if (!managePending || manageBusy) return;
    var job = managePending;
    var run;
    manageBusy = true;
    setManageButtons();
    try {
      run = job.kind === 'prompts' ? store.importPrompts(job.payload, mode) : store.importHistory(job.payload, mode);
    } catch (e) {
      manageBusy = false;
      setManageButtons();
      setManageStatus(S('backupStorageFailed'));
      return;
    }
    Promise.resolve(run).then(function (res) {
      manageBusy = false;
      setManageButtons();
      if (!res || !res.ok) {
        els.managePreview.hidden = !managePending;
        els.manageConfirm.hidden = true;
        manageConfirming = false;
        setManageStatus(S(manageErrorKey(res)));
        focusSoft(els.manageRestore);
        return;
      }
      managePending = null;
      manageConfirming = false;
      els.managePreview.hidden = true;
      els.manageConfirm.hidden = true;
      if (job.kind === 'prompts') {
        var promptMessage = mode === 'replace'
          ? fillCounts(S('backupReplacePromptsDone'), res.total, 0)
          : fillCounts(S('backupImportPromptsDone'), res.added, 0);
        if (res.skipped) promptMessage += ' ' + fill(S('backupSkipped'), res.skipped);
        setManageStatus(promptMessage);
        if (promptsOpen) loadPrompts();
        return;
      }
      var historyMessage = mode === 'replace'
        ? fillCounts(S('backupReplaceHistoryDone'), res.totalConversations, res.messagesAdded)
        : fillCounts(S('backupImportHistoryDone'), res.conversationsAdded, res.messagesAdded);
      if (res.conversationsSkipped) {
        historyMessage += ' ' + fill(S('backupSkipped'), res.conversationsSkipped);
      }
      setManageStatus(historyMessage);
      if (mode === 'replace') {
        /* The stored pointer and every stored conversation were replaced, so the
           transcript in memory must not outlive them. */
        activeId = '';
        history = [];
        retryText = '';
        queuedText = '';
        composing = false;
        renderLog();
        syncPresence();
        labelSend();
      }
      if (historyOpen) loadHistory();
    }, function () {
      manageBusy = false;
      setManageButtons();
      els.managePreview.hidden = !managePending;
      els.manageConfirm.hidden = true;
      manageConfirming = false;
      setManageStatus(S('backupStorageFailed'));
      focusSoft(els.manageRestore);
    });
  }

  function requestManageRestore() {
    if (!managePending || manageBusy) return;
    if (manageMode() === 'replace') {
      manageConfirming = true;
      els.manageConfirmText.textContent = S(
        managePending.kind === 'prompts' ? 'backupConfirmPrompts' : 'backupConfirmHistory'
      );
      els.managePreview.hidden = true;
      els.manageConfirm.hidden = false;
      focusSoft(els.manageConfirmCancel);
      return;
    }
    runManageImport('merge');
  }

  function confirmManageReplace() {
    if (!managePending || manageBusy) return;
    manageConfirming = false;
    els.manageConfirm.hidden = true;
    runManageImport('replace');
  }

  /* ---------------------------------------------------------------- */
  /* conversation                                                     */
  /* ---------------------------------------------------------------- */

  /* The composer follows the text: it grows to the content, stops at the same ceiling the
     sheet declares, and scrolls inside itself after that. */
  function grow() {
    var el = els.input;
    el.style.height = 'auto';
    var max = Math.min(168, Math.max(64, Math.floor(global.innerHeight * 0.26)));
    el.style.height = Math.min(max, Math.max(40, el.scrollHeight)) + 'px';
  }

  /* Dropping the inline height returns the empty field to the compact height it had before
     the first keystroke, instead of leaving the tall box the sent draft had grown into. */
  function compactComposer() {
    els.input.style.height = '';
  }

  function count() {
    var left = LIMITS.maxChars - els.input.value.length;
    els.counter.textContent = left < 200 ? String(Math.max(0, left)) : '';
    syncDraftClear();
  }

  /* Clear belongs to the draft only: it disappears the moment there is nothing to remove. */
  function syncDraftClear() {
    if (!els.draftClear) return;
    var empty = !els.input.value;
    els.draftClear.hidden = empty;
    els.draftClear.disabled = empty;
  }

  function lastUserText() {
    for (var i = history.length - 1; i >= 0; i--) {
      if (history[i].role === 'user') return history[i].text;
    }
    return '';
  }

  /* Loads the newest prompt back into the same field. It never sends: Send stays the only
     action that leaves the page. */
  function beginEdit() {
    var target = editCandidate();
    if (!target) return;
    editState = target;
    retryText = '';
    labelSend();
    els.input.value = target.question.text;
    grow();
    count();
    composing = true;
    showNotice('', false);
    focusSoft(els.input);
    try { els.input.setSelectionRange(els.input.value.length, els.input.value.length); } catch (e) {}
    syncPresence();
  }

  /* The stored pair is rewritten in place; the in-memory turn is already the same objects. */
  function replacePair(question, reply, text) {
    if (!storeReady() || !question.recordId || !reply.recordId || !activeId) return;
    reply.conversationId = activeId;
    reply.saving = store.replaceTurnPair(activeId, question.recordId, reply.recordId, text).catch(function () {
      return null;
    });
  }

  function submit(text) {
    var body = String(text === undefined ? els.input.value : text).replace(/^\s+|\s+$/g, '');
    if (!body && retryText) body = retryText;
    if (busy || !body) return;
    if (body.length > LIMITS.maxChars) { showNotice(S('tooLong'), false); return; }
    if (!configured()) { showNotice(S('notConfigured'), false); return; }
    if (global.navigator && global.navigator.onLine === false) { showNotice(S('offline'), true); return; }
    if (!sendable()) {
      /* The check is still being decided or armed; send again the moment it answers. */
      queuedText = body;
      ensureReady();
      if (verification === true) setStatus(S('verifying'), 'pending');
      return;
    }
    showNotice('', false);
    retryText = '';
    labelSend();

    /* An active Edit rewrites the last pair instead of appending a new one. It is re-checked
       here because the conversation may have moved since the prompt was loaded. */
    var target = editState && editCandidate();
    var question;
    var reply;
    if (target) {
      question = target.question;
      reply = target.reply;
      if (!reply) {
        reply = { role: 'assistant', text: '', state: 'pending', id: 'a' + (turnId++), recommendations: [], question: question };
        history.push(reply);
      }
      question.text = body;
      question.state = 'done';
      delete question.interrupted;
      reply.text = '';
      reply.state = 'pending';
      reply.recommendations = [];
      delete reply.errorCode;
      delete reply.errorData;
      delete reply.interrupted;
      delete reply.stoppedManually;
      delete reply.saved;
      delete reply.sessionRetried;
      delete reply.policyRetried;
      reply.saving = null;
    } else {
      question = { role: 'user', text: body, state: 'done', id: 'u' + (turnId++) };
      history.push(question);
      reply = { role: 'assistant', text: '', state: 'pending', id: 'a' + (turnId++), recommendations: [], question: question };
      history.push(reply);
    }
    editState = null;
    var seq = ++runSeq;

    busy = true;
    busySince = Date.now();
    composing = false;
    /* The same button becomes Stop, so it stays enabled; New Conversation waits. */
    els.send.disabled = false;
    els.clear.disabled = true;
    labelSend();
    syncPresence();

    if (history.length > LIMITS.historyKeep) history = history.slice(-LIMITS.historyKeep);
    /* The pair is written immediately, so a reload mid-answer can recover the question and
       mark the answer interrupted instead of losing the exchange. */
    if (target) replacePair(question, reply, body);
    else savePair(question, reply, body);
    els.input.value = '';
    compactComposer();
    count();
    renderLog(true);
    setStatus(S('thinking'), 'pending');
    run(reply, seq);
  }

  function run(reply, seq) {
    var plan = payload();
    if (!plan) { finish(reply, S('unknown'), 'retry', 'unknown'); return; }
    var chain = sessionUsable() ? Promise.resolve({ ok: true }) : newSession();
    chain.then(function (gate) {
      /* A stop or a newer send owns the panel now; this run must not touch it. */
      if (seq !== runSeq) return;
      if (gate.refused) {
        if (gate.refused === 'challenge') { finish(reply, S('noTurnstile'), 'challenge', 'challenge_failed'); return; }
        if (gate.refused === 'network') { finish(reply, S('offline'), 'offline', 'network'); return; }
        if (gate.refused === 'retry') { runAgain(reply, 'policy', seq); return; }
        finish(reply, S('unknown'), 'retry', 'unknown');
        return;
      }
      return post('/v1/complete', plan, session.token, LIMITS.requestMs).then(function (res) {
        if (seq !== runSeq) return;
        if (res.network) {
          finish(reply, res.timeout ? S('timeout') : S('offline'), res.timeout ? 'retry' : 'offline',
            res.timeout ? 'timeout' : 'network');
          return;
        }
        var code = res.data && res.data.error;
        if (res.status === 401 && code === 'token_expired') {
          session = { token: '', expiresAt: 0 };
          runAgain(reply, 'session', seq);
          return;
        }
        if (res.status === 401) session = { token: '', expiresAt: 0 };
        if (res.status === 429 || res.status >= 400 || !res.data || !res.data.ok) {
          var failed = code || ('http_' + res.status);
          reply.errorData = res.data || {};
          finish(reply, describeError(failed, res.data), res.status === 429 ? 'wait' : 'retry', failed);
          return;
        }
        reply.text = String(res.data.reply || '');
        reply.recommendations = Array.isArray(res.data.recommendations) ? res.data.recommendations.slice(0, 6) : [];
        reply.state = 'done';
        if (res.data.session && res.data.session.expires_at) {
          session.expiresAt = Number(res.data.session.expires_at) || session.expiresAt;
        }
        finish(reply, '', '');
      });
    }).catch(function () {
      if (seq !== runSeq) return;
      finish(reply, S('unknown'), 'retry', 'unknown');
    });
  }

  /* One automatic retry per turn, per cause. A turn can lose a session and lose the policy
     assumption in the same breath — the session aged out at the very moment the Worker started
     asking for a human check — and sharing one flag between the two made that second cause
     surface as a failure the visitor did nothing to deserve. Neither cause can loop: each is
     allowed once, and a third refusal ends the turn with Try again. */
  function runAgain(reply, cause, seq) {
    var key = cause === 'session' ? 'sessionRetried' : 'policyRetried';
    if (reply[key]) { finish(reply, S('unknown'), 'retry', 'unknown'); return; }
    reply[key] = true;
    run(reply, seq);
  }

  function finish(reply, message, kind, code) {
    if (reply.state === 'pending') {
      reply.state = 'failed';
      reply.text = message;
      /* Only the stable code is written to the transcript; the sentence stays a render-time
         concern, so a reload in another language still reads correctly. */
      reply.errorCode = code || 'unknown';
      /* A refused question leaves the model context with its reply, so pressing Try again asks
         it once instead of twice. The bubble stays in the log because the visitor still needs to
         see what was lost, and the class is kept off so only the reply reads as the failure. */
      if (reply.question) reply.question.state = 'failed';
    }
    busy = false;
    els.clear.disabled = false;
    setStatus('', '');
    if (kind === 'retry' || kind === 'wait') {
      retryText = lastUserText();
      resetChallenge();
    }
    if (kind === 'offline') showNotice(message, true);
    /* A completed answer is not an error state: nothing may be left standing under the log. */
    else if (reply.state === 'done') showNotice('', false);
    els.send.disabled = false;
    labelSend();
    renderLog();
    focusSoft(els.input);
    syncPresence();
    persistReply(reply);
  }

  /* Cancels the request in flight and ends its turn where it stands. The sequence bump makes
     every late callback of this run a no-op, so nothing can append after a stop or overwrite a
     conversation started afterwards. */
  function stopTurn() {
    if (!busy) return;
    runSeq++;
    var call = activeCall;
    activeCall = null;
    if (call) {
      call.aborted = true;
      try { if (call.controller) call.controller.abort(); } catch (e) {}
    }
    var reply = null;
    var i;
    for (i = history.length - 1; i >= 0; i--) {
      if (history[i].role === 'assistant' && history[i].state === 'pending') { reply = history[i]; break; }
    }
    if (reply) {
      reply.state = 'failed';
      reply.interrupted = true;
      reply.stoppedManually = true;
      /* The unanswered question leaves the model context with its reply, exactly as a
         refused turn does; the bubble itself stays readable. */
      if (reply.question && reply.question.state === 'done') reply.question.state = 'failed';
    }
    busy = false;
    composing = false;
    els.clear.disabled = false;
    els.send.disabled = !configured();
    setStatus('', '');
    showNotice('', false);
    labelSend();
    renderLog();
    syncPresence();
    focusSoft(els.input);
    if (reply) persistReply(reply);
  }

  els.send.addEventListener('click', function () {
    if (!busy) { submit(); return; }
    /* A double click on Send must not turn into send-then-stop. A click inside the
       double-click reach of the submission is ignored; a later, deliberate one stops. */
    if (Date.now() - busySince < 250) return;
    stopTurn();
  });

  if (els.draftClear) {
    els.draftClear.addEventListener('click', function () {
      if (!els.input.value) return;
      els.input.value = '';
      compactComposer();
      count();
      composing = false;
      syncPresence();
      focusSoft(els.input);
    });
  }
  /* Enter is a line break, never a send: the textarea keeps its native editing behavior —
     including Shift+Enter and the Enter that confirms an IME composition — and only the Send
     button submits. The keyboard's other shortcuts stay out of the typing area. */
  els.input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') e.stopPropagation();
  });
  els.input.addEventListener('input', function () {
    /* maxlength only guards typed characters; a paste through autofill or an extension can
       exceed it, and the server refuses the message outright. */
    if (els.input.value.length > LIMITS.maxChars) els.input.value = els.input.value.slice(0, LIMITS.maxChars);
    if (retryText) { retryText = ''; labelSend(); }
    grow();
    count();
    if (!busy && !composing) { composing = true; syncPresence(); }
  });

  els.clear.addEventListener('click', function () {
    startNewConversation();
    editingId = '';
    pendingDelete = null;
    if (els.historyConfirm) els.historyConfirm.hidden = true;
    closeHistoryView(false);
    focusSoft(els.input);
  });

  els.historyOpenBtn.addEventListener('click', function () {
    if (!storeReady()) { setStatus(S('historyUnavailable'), 'idle'); return; }
    if (historyOpen) closeHistoryView();
    else openHistoryView();
  });
  els.historyBack.addEventListener('click', function () { closeHistoryView(); });
  els.historyNew.addEventListener('click', function () {
    startNewConversation();
    closeHistoryView();
  });
  els.historyCancel.addEventListener('click', function () {
    pendingDelete = null;
    drawConfirm();
    focusSoft(els.historyList);
  });
  els.historyConfirmDelete.addEventListener('click', runDelete);
  els.historyDeleteAll.addEventListener('click', function () {
    if (!lastList.length || !storeReady()) return;
    editingId = '';
    pendingDelete = { type: 'all' };
    drawHistory();
    focusSoft(els.historyConfirmDelete);
  });

  if (els.promptsOpenBtn) {
    els.promptsOpenBtn.addEventListener('click', function () {
      if (!promptsReady()) return;
      if (promptsOpen) closePromptsView();
      else openPromptsView();
    });
    els.promptsBack.addEventListener('click', function () { closePromptsView(); });
    els.promptsNew.addEventListener('click', function () { startPromptForm(null); });
    els.promptsSearch.addEventListener('input', function () {
      promptQuery = els.promptsSearch.value || '';
      drawPrompts();
    });
    els.promptsCancel.addEventListener('click', function () {
      pendingPromptDelete = null;
      drawPrompts();
      focusSoft(els.promptsList);
    });
    els.promptsConfirmDelete.addEventListener('click', runPromptDelete);
    els.promptsFormCancel.addEventListener('click', closePromptForm);
    els.promptsFormSave.addEventListener('click', savePromptForm);
    els.promptsName.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); savePromptForm(); }
    });
    els.promptsText.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); savePromptForm(); }
    });
  }

  if (els.gear) {
    els.gear.addEventListener('click', openManage);
    /* The nested dialog owns Escape while it is open: cancel bubbles to no one else. */
    els.manage.addEventListener('cancel', onManageCancel);
    /* Handled on keydown as well as cancel: engines differ on whether Escape in a nested
       modal raises cancel, and the layered order must not depend on that. */
    els.manage.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      manageEscape();
    });
    els.manage.addEventListener('click', function (e) {
      if (e.target === els.manage) closeManage();
    });
    els.manage.addEventListener('close', function () {
      if (els.manage.open) return;
      els.gear.setAttribute('aria-expanded', 'false');
      resetManageState();
    });
    els.manageClose.addEventListener('click', function () { closeManage(); });
    els.manageHistoryOpen.addEventListener('click', function () {
      if (!storeReady()) { setManageStatus(S('historyUnavailable')); return; }
      closeManage(false);
      openHistoryView();
    });
    els.managePromptsOpen.addEventListener('click', function () {
      if (!promptsReady()) { setManageStatus(S('backupUnavailable')); return; }
      closeManage(false);
      openPromptsView();
    });
    els.manageExportHistory.addEventListener('click', exportHistoryBackup);
    els.manageImportHistory.addEventListener('click', function () { pickBackup('history'); });
    els.manageExportPrompts.addEventListener('click', exportPromptsBackup);
    els.manageImportPrompts.addEventListener('click', function () { pickBackup('prompts'); });
    els.manageFile.addEventListener('change', onManageFile);
    els.manageCancel.addEventListener('click', cancelManagePreview);
    els.manageRestore.addEventListener('click', requestManageRestore);
    els.manageConfirmCancel.addEventListener('click', cancelManageConfirm);
    els.manageConfirmReplace.addEventListener('click', confirmManageReplace);
    for (var modeIndex = 0; modeIndex < els.manageModeInputs.length; modeIndex++) {
      els.manageModeInputs[modeIndex].addEventListener('change', updateManageModeText);
    }
  }

  /* ---------------------------------------------------------------- */
  /* keyboard: while this panel is open the player's shortcuts stop   */
  /* ---------------------------------------------------------------- */

  global.addEventListener('keydown', function (e) {
    /* The settings gateway is open above this panel. Its Escape is handled here, on window
       capture, because a document-level capture guard elsewhere on the page can stop the
       event before it reaches either dialog; a sibling listener on this same node is the
       last place that still sees it. */
    if (els.manage && els.manage.open) {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        manageEscape();
      }
      return;
    }
    if (!dialog.open || covered()) return;
    if (e.defaultPrevented) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      /* A rename is cancelled before the view: the field is marked done first, so its
         blur cannot turn the same Escape into a save. */
      if (historyOpen && editingId) {
        if (cancelRename) cancelRename();
        else { editingId = ''; drawHistory(); }
        focusSoft(els.historyList);
        return;
      }
      if (historyOpen) { closeHistoryView(); return; }
      /* Same layering in the prompt library: the delete question, then the form, then the
         view itself, then the window. */
      if (promptsOpen) {
        if (pendingPromptDelete) {
          pendingPromptDelete = null;
          drawPrompts();
          focusSoft(els.promptsList);
          return;
        }
        if (promptFormOpen) { closePromptForm(); return; }
        closePromptsView();
        return;
      }
      close();
      return;
    }
    var typing = doc.activeElement === els.input || doc.activeElement === els.counter;
    /* Nothing typed here may reach the transport keys behind the panel, and a remote
       sends Space as often as Enter. */
    if (!typing && (PLAYER_KEYS[e.key] || e.key === ' ' || e.key === 'Spacebar')) e.stopPropagation();
  }, true);

  /* The page is going away: the in-memory copy is dropped and the saved transcript remains
     device-local for the next visit. Nothing is written on the way out — a reply still in
     flight stays pending on disk and is shown as interrupted next time. */
  global.addEventListener('pagehide', function () {
    history = [];
    session = { token: '', expiresAt: 0 };
    challenge = { state: 'idle', token: '' };
    /* A page restored from the back/forward cache would otherwise keep sending without
       ever asking the Worker whether the setting still says that is allowed. */
    verification = null;
    verificationProbe = null;
    retryText = '';
    queuedText = '';
    editState = null;
    runSeq++;
    if (activeCall) {
      activeCall.aborted = true;
      try { if (activeCall.controller) activeCall.controller.abort(); } catch (e) {}
      activeCall = null;
    }
    Presence.stop();
  });

  /* A backgrounded tab has no frames to draw and a resized panel has a canvas to remeasure;
     both are handled without a timer of their own. */
  doc.addEventListener('visibilitychange', function () {
    if (!dialog.open) return;
    if (doc.hidden) Presence.stop(); else Presence.update();
  });
  global.addEventListener('resize', function () {
    if (dialog.open) Presence.update();
  });

  paintStatic();
  restore();

  global.VoidIntelligence = {
    open: open,
    close: close,
    configured: configured,
    lang: function () { return lang; },
    setLang: function (next) {
      if (!STR[next]) return false;
      lang = next;
      paintStatic();
      return true;
    },
    history: function () { return history.slice(); },
    clear: function () { history = []; editState = null; renderLog(); },
    base: function () { return CONFIG.base; }
  };
})(typeof window !== 'undefined' ? window : globalThis, document);
