import type { UpdateCardLocaleCopy } from "../update-card-content";

const copy: UpdateCardLocaleCopy = {
  cards: [
    {
      id: "composer-metrics",
      tag: "Новое · Чат",
      title: "Скорость ответа видна прямо в поле ввода",
      paragraphs: [
        "В пустом поле чередуются подсказки о панели плагинов, сочетании клавиш для её вызова и командах с / и @.",
        "Во время ответа здесь видны время до первого токена и скорость генерации. На месте кнопки отправки появляется кнопка остановки.",
        "Скорость рассчитывается из четырёх символов на токен. Знак ≈ означает оценку, которая обновляется не чаще раза в секунду.",
      ],
      credit: {
        author: "@Tioit-Wang",
        authorUrl: "https://github.com/Tioit-Wang",
        label: "PR #2816",
        url: "https://github.com/vastsa/PI-Desktop/pull/2816",
      },
      action: {
        label: "Посмотреть изменения",
        target: { kind: "external", url: "https://github.com/vastsa/PI-Desktop/pull/2816" },
      },
      preview: "composer",
    },
    {
      id: "thinking-excerpt",
      tag: "Улучшено · Рассуждения",
      title: "Рассуждения прокручиваются по одной строке",
      paragraphs: [
        "В заголовке видна одна строка рассуждений. Она обновляется каждые 24 символа, поэтому текст меньше скачет.",
        "После завершения остаётся последняя строка. Если отключить показ рассуждений, во время работы видна только эта строка и пометка о скрытом тексте.",
        "Оба переключателя сверху меняют реальные настройки. Нажми на любой из них, чтобы сразу применить изменение и повторить пример.",
      ],
      credit: {
        author: "@vastsa",
        authorUrl: "https://github.com/vastsa",
        label: "PR #2773",
        url: "https://github.com/vastsa/PI-Desktop/pull/2773",
        note: "исправляет #2690",
      },
      action: {
        label: "Открыть настройки",
        target: { kind: "settings", tab: "chat", anchor: "settings.showThinking" },
      },
      preview: "thinking",
    },
    {
      id: "session-goal",
      tag: "Новое · Цель",
      title: "Цель сохраняется в сессии, а шрифт кода можно выбрать отдельно",
      paragraphs: [
        "Панель над полем ввода показывает цель, её состояние, лимиты и расход. Изменения цели действуют со следующего хода.",
        "Модель может записать прогресс и отложить следующий ход до заданного времени. Приложение продолжит работу даже после перезапуска. Оно проверяет лишь структуру отчёта модели, поэтому результат стоит проверить отдельно.",
        "В разделе «Настройки» → «Оформление» появился «Шрифт кода». Можно сменить моноширинный шрифт, сохранив прежний шрифт интерфейса.",
      ],
      credit: {
        author: "@Tioit-Wang",
        authorUrl: "https://github.com/Tioit-Wang",
        label: "PR #2836",
        url: "https://github.com/vastsa/PI-Desktop/pull/2836",
        note: "по #1995 и #1856",
      },
      action: {
        label: "Открыть настройки",
        target: { kind: "settings", tab: "appearance", anchor: "settings.codeFont" },
      },
      preview: "goal",
    },
    {
      id: "recent-sessions-shape",
      tag: "Улучшено · Боковая панель",
      title: "Настрой список недавних сессий",
      paragraphs: [
        "Выбери от 5 до 50 строк на странице. После десятой строки появится прокрутка. Кнопка «Загрузить ещё» добавит столько же строк, сколько на странице.",
        "Если отключить сворачивание, раздел останется открытым, а стрелка в заголовке исчезнет. Все сессии сохранятся в своих проектах.",
      ],
      credit: {
        author: "@Tioit-Wang",
        authorUrl: "https://github.com/Tioit-Wang",
        label: "Issue #2714",
        url: "https://github.com/vastsa/PI-Desktop/issues/2714",
        note: "вместе с #2706",
      },
      action: {
        label: "Открыть настройки",
        target: { kind: "settings", tab: "appearance", anchor: "settings.sidebarRecentSessionsPageSize" },
      },
      preview: "recent",
      roomy: true,
    },
    {
      id: "browser-tab-mute",
      tag: "Новое · Браузер",
      title: "Выключай звук в отдельной вкладке",
      paragraphs: [
        "На панели браузера рядом с кнопкой открытия страницы во внешнем браузере появился переключатель звука. Он доступен после загрузки страницы. Программы экранного доступа озвучивают его состояние.",
        "У каждой вкладки своя настройка звука. Она сбрасывается при закрытии вкладки и недоступна инструменту браузера агента.",
      ],
      credit: {
        author: "@zszz3",
        authorUrl: "https://github.com/zszz3",
        label: "PR #2240",
        url: "https://github.com/vastsa/PI-Desktop/pull/2240",
      },
      action: {
        label: "Открыть браузер",
        target: { kind: "plugin", ref: "pi.browser/browser" },
      },
      preview: "browser",
    },
    {
      id: "file-manager-0-14",
      tag: "Плагин · Файлы",
      title: "Файловый менеджер 0.14.0",
      paragraphs: [
        "Файлы .env и .env.* снова можно редактировать в проекте. Доступ к закрытым ключам, .ssh, .npmrc и другим защищённым данным по-прежнему ограничен.",
        "Ссылки из предпросмотра Markdown открываются в системном браузере. Появились панель инструментов и карточка истории коммитов. Файлы можно перетаскивать в поле ввода.",
      ],
      credit: {
        author: "@Tioit-Wang",
        authorUrl: "https://github.com/Tioit-Wang",
        label: "PR #2817",
        url: "https://github.com/vastsa/PI-Desktop/pull/2817",
      },
      action: { label: "Открыть каталог плагинов", target: { kind: "page", page: "plugins" } },
      preview: "files",
    },
    {
      id: "memory-page-read-first",
      tag: "Плагин · Интерфейс памяти",
      title: "Записи памяти открываются для чтения",
      paragraphs: [
        "В верхней строке видны состояние памяти, уровни, поиск и запись с помощью ИИ. Разверни её, чтобы увидеть четыре переключателя, модель сжатия и шесть лимитов. При выключенной памяти раздел уже раскрыт.",
        "Выбери запись, чтобы увидеть текст и его версии. Кнопка «Изменить» открывает редактор. Счётчик учитывает лимит записи на этом уровне. Сохранённые изменения действуют сразу.",
      ],
      credit: {
        author: "@Tioit-Wang",
        authorUrl: "https://github.com/Tioit-Wang",
        label: "Enhancements 0.14.1",
        url: "https://github.com/Tioit-Wang/pi-plugin-official-enhancements/blob/main/CHANGELOG.md",
      },
      action: {
        label: "О версии 0.14.1",
        target: {
          kind: "external",
          url: "https://github.com/Tioit-Wang/pi-plugin-official-enhancements/blob/main/CHANGELOG.md",
        },
      },
      preview: "memoryNew",
    },
    {
      id: "memory-compaction",
      tag: "Плагин · Память",
      title: "При заполнении память автоматически сжимается",
      paragraphs: [
        "Системная инструкция объясняет, когда обращаться к памяти, куда писать и что нельзя сохранять. Текст из памяти служит справочным материалом.",
        "Когда уровень заполняется, выбранная модель сжимает его примерно до 80 % объёма. Предыдущая версия остаётся в истории, а запись повторяется один раз. Для лимитов проверяется только нижняя граница.",
      ],
      credit: {
        author: "@Tioit-Wang",
        authorUrl: "https://github.com/Tioit-Wang",
        label: "Сжатие в 0.14.1",
        url: "https://github.com/Tioit-Wang/pi-plugin-official-enhancements/blob/main/CHANGELOG.md",
      },
      action: {
        label: "Открыть журнал изменений",
        target: {
          kind: "external",
          url: "https://github.com/Tioit-Wang/pi-plugin-official-enhancements/blob/main/CHANGELOG.md",
        },
      },
      preview: "memoryBuiltin",
    },
  ],
  preview: {
    composer: { idle: "Ожидание", running: "Готовлю ответ", done: "Готово" },
    thinking: {
      text: "Сначала проверю расположение карточек, затем оба крайних положения и переход к нужной настройке. В конце сверю число делений с числом карточек.",
      on: "Показывать рассуждения · Вкл.",
      off: "Показывать рассуждения · Выкл.",
      steps: "Процесс · 2 шага",
      settledExcerpt: "Проверю, что карточка по центру и поле ввода видно",
      settledBody:
        "Проверю расположение, порядок слоёв и область нажатия карточек, чтобы поле ввода и кнопка отправки оставались доступными.",
      hiddenNote: "Рассуждения скрыты. Включи их переключателем выше.",
    },
    goal: {
      objective: "Собрать изменения после beta.2 в карточки выпуска beta.3",
      codeLang: "ts",
      codeLine: "const goal = await resumeGoal(sessionId)",
    },
    recent: {
      listed: "Показано {{listed}} · ещё {{more}}",
      all: "Показаны все {{total}}",
      folded: "Раздел свёрнут · в проектах осталось сессий {{total}}",
      note: "Стрелка в заголовке сворачивает раздел. Отключи сворачивание, чтобы список всегда оставался открытым.",
      sessions: [
        { title: "Карточки выпуска beta.3", source: "Pi", time: "Сейчас", active: true },
        { title: "Как работает поиск обновлений", project: "PI-Desktop", time: "12 мин" },
        { title: "Новый вид страницы памяти", project: "enhancements", time: "1 ч" },
        { title: "Файловый менеджер 0.14.0", project: "file-manager", time: "Сегодня" },
        { title: "Проверки перед выпуском", project: "PI-Desktop", time: "Вчера" },
        { title: "Панель цели закрывает ввод", project: "PI-Desktop", time: "Вчера" },
        { title: "Скрипт миграции host-core", project: "PI-Desktop", time: "Пн" },
        { title: "Кнопка звука в браузере", project: "PI-Desktop", time: "Пн" },
        { title: "Ссылки на разделы настроек", project: "PI-Desktop", time: "Неделю назад" },
        { title: "Пропали значки плагинов", project: "PI-Desktop", time: "Неделю назад" },
        { title: "Скорость локальной модели", time: "3 недели назад" },
        { title: "Переименование сессии", project: "PI-Desktop", time: "3 недели назад" },
      ],
    },
    browser: {
      audible: "Звук включён",
      muted: "Звук выключен · воспроизведение идёт",
      tabA: "Радио",
      tabB: "Документация",
      title: "Ночной полёт · эмбиент",
      subtitle: "Сейчас играет · 24:18",
      tracks: ["Ночной полёт", "Пока идёт дождь", "Длинная выдержка"],
    },
    files: {
      ready: "Разрешения обновлены",
      root: "Корень проекта",
      editable: "Можно изменить",
      drop: "Перетащи файл в поле ввода, чтобы добавить ссылку",
      rows: [
        { name: "src", kind: "folder" },
        { name: "package.json", kind: "file" },
        { name: ".env.local", kind: "file", note: "editable" },
        { name: ".env.example", kind: "file" },
        { name: "README.md", kind: "file" },
        { name: ".gitignore", kind: "file" },
      ],
    },
    memoryNew: {
      panel: "Записи памяти",
      scope: "Пользователь · 3 записи",
      create: "Новая запись",
      edit: "Изменить",
      entries: [
        { title: "Порядок выпуска", body: "Сначала запусти тесты, потом обнови журнал изменений." },
        { title: "Язык ответа", body: "Отвечай по-русски и указывай номера строк в ссылках на файлы." },
        { title: "Лимиты", body: "Для лимитов проверяется только нижняя граница." },
      ],
    },
    memoryBuiltin: {
      policyTag: "Всегда включено",
      policySource: "Системная инструкция · memory-policy.md",
      level: "Уровень пользователя",
      model: "Для сжатия используется модель чата",
      usageFull: "50 / 50 записей · 3 980 / 4 000 знаков",
      usageAfter: "40 / 50 записей · 3 180 / 4 000 знаков",
      full: "Достигнут лимит · идёт сжатие",
      compacted: "Сжато · предыдущая версия в истории",
      limits: "500 знаков на запись · 50 записей · всего 4 000 знаков",
      limitsNote: "проверяется только нижняя граница",
    },
  },
};

export default copy;
