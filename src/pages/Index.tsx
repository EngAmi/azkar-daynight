import { Link } from "@tanstack/react-router";
import { useState, useEffect, useMemo, useRef } from "react";
import { motion, AnimatePresence, PanInfo } from "framer-motion";
import { Moon, Settings2, Sun } from "lucide-react";
import { getMorningAdhkar, getEveningAdhkar, type SessionType, type Dhikr } from "@/data/adhkar";
import { BreathingCircle } from "@/components/BreathingCircle";
import { DhikrFadl } from "@/components/DhikrFadl";
import { ThemeToggle } from "@/components/ThemeToggle";
import { FontSizeControl } from "@/components/FontSizeControl";
import { ArabicFontControl } from "@/components/ArabicFontControl";
import { LargeReadToggle } from "@/components/LargeReadToggle";
import { SeoHead } from "@/components/SeoHead";
import { useTheme } from "@/hooks/useTheme";
import { useFontScale } from "@/hooks/useFontScale";
import { useAccessibility } from "@/hooks/useAccessibility";
import { useIsMobile } from "@/hooks/use-mobile";
import { useFocusLock } from "@/hooks/useFocusLock";
import { getCurrentSessionType } from "@/lib/timeOfDay";
import { prefetchSessionAudio, resolveAudioUrl } from "@/lib/prefetchAudio";
import { installReminderScheduler } from "@/lib/notifications";
import { ReminderSettings } from "@/components/ReminderSettings";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";

interface SessionState {
  index: number;
  rep: number;
  completed: boolean;
  /** ms epoch of the last user-driven change; used to detect stale sessions across periods */
  updatedAt?: number;
}

const initialSession: SessionState = { index: 0, rep: 0, completed: false };

const STORAGE_KEY = "adhkar:lastSession:v1";

interface PersistedState {
  activeTab: SessionType;
  focusMode: boolean;
  morningState: SessionState;
  eveningState: SessionState;
}

/** تفضيل اختياري: استعادة موضع الذكر بعد الإغلاق/إعادة التحميل (افتراضيًا مفعّل). */
const RESUME_PREF_KEY = "azkar-resume-enabled";

function readResumePref(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return localStorage.getItem(RESUME_PREF_KEY) !== "0";
  } catch {
    return true;
  }
}

/** تحقق آمن من الحالة المحفوظة: أي قيمة تالفة أو خارج النطاق تُهمَل بدل أن تكسر الجلسة. */
function sanitizeState(raw: unknown, list: Dhikr[]): SessionState | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const s = raw as Record<string, unknown>;
  const index = Number(s["index"]);
  const rep = Number(s["rep"]);
  if (!Number.isInteger(index) || index < 0 || index >= list.length) return undefined;
  const max = list[index]?.count ?? 1;
  if (!Number.isInteger(rep) || rep < 0 || rep >= max) return undefined;
  const updatedAt = Number(s["updatedAt"]);
  const validTime = Number.isFinite(updatedAt) && updatedAt > 0 && updatedAt <= Date.now() + 60_000;
  const out: SessionState = { index, rep, completed: s["completed"] === true };
  if (validTime) out.updatedAt = updatedAt;
  return out;
}

// ملاحظة: لا يلمس هذا المفتاح مواضع تشغيل التسجيلات (azkar-audio-position) إطلاقًا.
function loadPersisted(): Partial<PersistedState> {
  if (typeof window === "undefined") return {};
  if (!readResumePref()) return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const out: Partial<PersistedState> = {};
    if (parsed.activeTab === "morning" || parsed.activeTab === "evening") out.activeTab = parsed.activeTab;
    if (typeof parsed.focusMode === "boolean") out.focusMode = parsed.focusMode;
    const m = sanitizeState(parsed.morningState, getMorningAdhkar());
    const e = sanitizeState(parsed.eveningState, getEveningAdhkar());
    if (m) out.morningState = m;
    if (e) out.eveningState = e;
    return out;
  } catch {
    return {};
  }
}

/**
 * حدود الفترة الزمنية الحالية لكل نوع أذكار (بحسب توقيت المستخدم المحلي):
 *  - الصباح: من الساعة 3 صباحًا اليوم.
 *  - المساء: من الساعة 3 مساءً اليوم (أو أمس إن كان الوقت الحالي قبل 3 صباحًا).
 * تُستخدم لتحديد ما إذا كانت الجلسة المحفوظة لا تزال ضمن نفس الفترة الصالحة للاستئناف.
 */
function periodStart(type: SessionType, now: Date = new Date()): number {
  const d = new Date(now);
  if (type === "morning") {
    d.setHours(3, 0, 0, 0);
    return d.getTime();
  }
  // evening
  if (now.getHours() < 3) {
    d.setDate(d.getDate() - 1);
  }
  d.setHours(15, 0, 0, 0);
  return d.getTime();
}

function isResumable(state: SessionState, type: SessionType): boolean {
  if (!state || state.completed) return false;
  if (state.index === 0 && state.rep === 0) return false;
  if (!state.updatedAt) return false;
  return state.updatedAt >= periodStart(type);
}

interface IndexProps {
  /** Force a specific tab on mount — used by /azkar-sabah and /azkar-massa routes */
  initialTab?: SessionType;
  /** Visible H1 override for dedicated SEO routes */
  pageHeading?: string;
  /** Visible subtitle under H1 for dedicated SEO routes */
  pageSubheading?: string;
}

const Index = ({ initialTab, pageHeading, pageSubheading }: IndexProps = {}) => {
  const [isReady, setIsReady] = useState(false);
  // يعتمد على المنطقة الزمنية المحلية للمستخدم تلقائيًا (Intl) لضمان توحيد السلوك عبر الأجهزة.
  const defaultType: SessionType = getCurrentSessionType();

  const persisted = useMemo(() => loadPersisted(), []);

  // استئناف تلقائي: إن كانت هناك جلسة غير مكتملة من نفس الفترة، نفتح تبويبها مباشرة.
  // وإلا نعتمد على توقيت اليوم (صباح 3ص–2:59م، مساء غير ذلك).
  const autoResumeTab: SessionType | null = useMemo(() => {
    const m = persisted.morningState;
    const e = persisted.eveningState;
    const candidates: SessionType[] = [];
    if (m && isResumable(m, "morning")) candidates.push("morning");
    if (e && isResumable(e, "evening")) candidates.push("evening");
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0]!;
    // اختر الأحدث تعديلًا
    return (m!.updatedAt ?? 0) >= (e!.updatedAt ?? 0) ? "morning" : "evening";
  }, [persisted]);

  const [activeTab, setActiveTab] = useState<SessionType>(initialTab ?? autoResumeTab ?? defaultType);
  const [focusMode, setFocusMode] = useState<boolean>(persisted.focusMode ?? false);
  const [morningStateRaw, setMorningStateRaw] = useState<SessionState>(persisted.morningState ?? initialSession);
  const [eveningStateRaw, setEveningStateRaw] = useState<SessionState>(persisted.eveningState ?? initialSession);

  // Wrap the setters so every user-driven state change is timestamped automatically.
  // We only stamp when index/rep/completed actually change — pure timestamp-only writes
  // would loop with the persistence effect.
  const stampSetter =
    (setter: React.Dispatch<React.SetStateAction<SessionState>>) =>
    (updater: React.SetStateAction<SessionState>) => {
      setter((prev) => {
        const next = typeof updater === "function"
          ? (updater as (p: SessionState) => SessionState)(prev)
          : updater;
        const changed =
          next.index !== prev.index ||
          next.rep !== prev.rep ||
          next.completed !== prev.completed;
        return changed ? { ...next, updatedAt: Date.now() } : next;
      });
    };
  const setMorningState = useMemo(() => stampSetter(setMorningStateRaw), []);
  const setEveningState = useMemo(() => stampSetter(setEveningStateRaw), []);
  const morningState = morningStateRaw;
  const eveningState = eveningStateRaw;

  // إشعار الاستئناف التلقائي — يظهر مرة واحدة لكل تبويب في كل فتح للتطبيق.
  const [resumedNotice, setResumedNotice] = useState<SessionType | null>(null);
  const acknowledgedTabs = useRef<Set<SessionType>>(new Set());

  const { theme } = useTheme();
  const isLight = theme === "light";
  const isMobile = useIsMobile();
  const mobileFocus = isMobile && focusMode;
  // Keep the reading surface clear by default; all utility controls remain one tap away.
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsAnnounce, setSettingsAnnounce] = useState("");
  const settingsToggleRef = useRef<HTMLButtonElement>(null);
  const settingsPanelRef = useRef<HTMLDivElement>(null);
  const changeSettings = (next: boolean, reason: "user" | "auto") => {
    setSettingsOpen(next);
    setSettingsAnnounce(
      next
        ? "تم إظهار إعدادات القراءة: حجم الخط، نوع الخط، وضع الوصول، التذكيرات، والمظهر."
        : reason === "auto"
          ? "أُخفيت إعدادات القراءة لتتفرغ للذكر. يمكنك إظهارها من زر الإعدادات أعلى الصفحة."
          : "تم إخفاء إعدادات القراءة."
    );
    const panelHadFocus = !!settingsPanelRef.current?.contains(document.activeElement);
    requestAnimationFrame(() => {
      if (next && reason === "user") {
        settingsPanelRef.current?.querySelector<HTMLElement>("button, input, [tabindex]:not([tabindex='-1'])")?.focus();
      } else if (!next && (reason === "user" || panelHadFocus)) {
        settingsToggleRef.current?.focus();
      }
    });
  };
  const collapseOnRead = () => {
    if (isMobile && settingsOpen) changeSettings(false, "auto");
  };

  const settingsToggle = !focusMode ? (
    <Button
      ref={settingsToggleRef}
      type="button"
      variant="outline"
      size="sm"
      onClick={() => changeSettings(!settingsOpen, "user")}
      aria-expanded={settingsOpen}
      aria-controls="reading-settings"
      aria-label={settingsOpen ? "إخفاء الإعدادات" : "إظهار الإعدادات"}
      title={settingsOpen ? "إخفاء الإعدادات" : "إعدادات القراءة"}
      className="min-h-11 shrink-0 rounded-full border-border/50 bg-secondary/30 px-3 font-naskh text-xs text-muted-foreground hover:text-primary"
    >
      <Settings2 className="h-4 w-4" aria-hidden="true" />
      <span>الإعدادات</span>
    </Button>
  ) : null;

  // وضع التركيز المُقفل: بلا قوائم ولا مخارج ظاهرة، ولا تمرير للصفحة.
  const [locked, setLocked] = useState(false);

  // تفضيل الاستئناف — يُقرأ بعد التحميل لتجنّب اختلاف الهيدريشن.
  const [resumeEnabled, setResumeEnabled] = useState(true);
  useEffect(() => {
    setResumeEnabled(readResumePref());
  }, []);
  const toggleResume = () => {
    const next = !resumeEnabled;
    setResumeEnabled(next);
    try {
      localStorage.setItem(RESUME_PREF_KEY, next ? "1" : "0");
    } catch {
      // ignore
    }
  };
  const lockRef = useRef<HTMLDivElement>(null);
  const requestUnlock = useMemo(() => () => setLocked(false), []);
  const { exitHintVisible } = useFocusLock(locked, lockRef, requestUnlock);

  const enterFocus = (tab: SessionType) => {
    setActiveTab(tab);
    setFocusMode(true);
  };

  const resetProgress = () => {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
    setMorningStateRaw(initialSession);
    setEveningStateRaw(initialSession);
    setFocusMode(false);
    setLocked(false);
  };

  // Start over just the current tab (used by the resume prompt).
  const startOverActiveTab = () => {
    if (activeTab === "morning") {
      setMorningStateRaw({ ...initialSession, updatedAt: Date.now() });
    } else {
      setEveningStateRaw({ ...initialSession, updatedAt: Date.now() });
    }
  };

  useEffect(() => {
    // شاشة تهدئة قصيرة قبل ظهور الأذكار — تمنح المستخدم لحظة سكون
    const timer = setTimeout(() => setIsReady(true), 850);
    return () => clearTimeout(timer);
  }, []);

  // Install the daily-reminder scheduler once on mount.
  useEffect(() => {
    const uninstall = installReminderScheduler();
    return uninstall;
  }, []);

  // Deep-link support: ?session=morning|evening opens that tab in focus mode
  // (used by tap-to-open on notifications).
  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const s = params.get("session");
      if (s === "morning" || s === "evening") {
        setActiveTab(s);
        setFocusMode(true);
        params.delete("session");
        const q = params.toString();
        window.history.replaceState({}, "", window.location.pathname + (q ? `?${q}` : ""));
      }
    } catch {
      // ignore
    }
  }, []);

  // On mount: silently clear stale sessions from prior periods (e.g. yesterday's
  // morning still lingering when today's morning starts). Only same-period
  // incomplete sessions survive to trigger the resume prompt.
  useEffect(() => {
    if (morningStateRaw.updatedAt && morningStateRaw.updatedAt < periodStart("morning")) {
      setMorningStateRaw(initialSession);
    }
    if (eveningStateRaw.updatedAt && eveningStateRaw.updatedAt < periodStart("evening")) {
      setEveningStateRaw(initialSession);
    }
    // Intentionally empty deps — runs once on mount against the persisted values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // استئناف تلقائي صامت: نُكمل من مكان التوقّف دون أي نافذة أو قائمة،
  // ونكتفي بإشعار لطيف يختفي وحده مع إمكانية البدء من جديد.
  useEffect(() => {
    if (!isReady) return;
    if (acknowledgedTabs.current.has(activeTab)) return;
    const state = activeTab === "morning" ? morningStateRaw : eveningStateRaw;
    if (isResumable(state, activeTab)) {
      acknowledgedTabs.current.add(activeTab);
      setResumedNotice(activeTab);
    }
  }, [isReady, activeTab, morningStateRaw, eveningStateRaw]);

  // إخفاء الإشعار تلقائيًا بعد لحظات
  useEffect(() => {
    if (!resumedNotice) return;
    const t = setTimeout(() => setResumedNotice(null), 5000);
    return () => clearTimeout(t);
  }, [resumedNotice]);

  // Persist session state on changes
  const lastWritten = useRef<string>("");
  const latestSnapshot = useRef<string>("");
  useEffect(() => {
    try {
      const data: PersistedState = { activeTab, focusMode, morningState, eveningState };
      const json = JSON.stringify(data);
      lastWritten.current = json;
      latestSnapshot.current = json;
      localStorage.setItem(STORAGE_KEY, json);
    } catch {
      // ignore quota / private mode errors
    }
  }, [activeTab, focusMode, morningState, eveningState]);

  // ضمان الحفظ عند إغلاق المتصفح أو تصغير التطبيق فجأة: نكتب آخر لقطة
  // بشكل متزامن حتى يعود مكان الذكر بدقة عند إعادة الفتح، حتى دون شبكة.
  useEffect(() => {
    const flush = () => {
      if (!latestSnapshot.current) return;
      try {
        localStorage.setItem(STORAGE_KEY, latestSnapshot.current);
      } catch {
        // ignore
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    window.addEventListener("beforeunload", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("beforeunload", flush);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);


  // مزامنة التقدّم بين التبويبات المفتوحة: أي تبويب آخر يحدّث مكان الذكر
  // ضمن نفس وضع الصباح/المساء ينعكس هنا فورًا، مع الاحتفاظ بالأحدث فقط.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY || !e.newValue) return;
      if (e.newValue === lastWritten.current) return;
      let incoming: Partial<PersistedState>;
      try {
        incoming = JSON.parse(e.newValue);
      } catch {
        return;
      }
      lastWritten.current = e.newValue;
      const adopt = (
        next: SessionState | undefined,
        current: SessionState,
        setter: React.Dispatch<React.SetStateAction<SessionState>>
      ) => {
        if (!next || typeof next.index !== "number") return;
        if ((next.updatedAt ?? 0) <= (current.updatedAt ?? 0)) return;
        if (
          next.index === current.index &&
          next.rep === current.rep &&
          next.completed === current.completed
        ) {
          return;
        }
        setter(next);
      };
      adopt(incoming.morningState, morningStateRaw, setMorningStateRaw);
      adopt(incoming.eveningState, eveningStateRaw, setEveningStateRaw);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [morningStateRaw, eveningStateRaw]);



  return (
    <div className={`relative flex flex-col min-h-[100dvh] bg-background overflow-hidden transition-[background-color,color] duration-[900ms] ease-[cubic-bezier(0.22,0.61,0.36,1)] ${focusMode ? "focus-mode" : ""}`}>
      {/* canonical الجذر — يُعاد تطبيقه دائمًا عند العودة لهذه الصفحة لمنع تسرّب canonical من المسارات المخصّصة */}
      {!pageHeading && (
        <SeoHead
          title="أذكار الصباح والمساء — الذاكرين | تطبيق الأذكار اليومية بصوت القارئ"
          description="أذكار الصباح والمساء من القرآن والسنة الصحيحة، مع عدّاد التسبيح والاستماع بصوت القارئ. تطبيق الذاكرين: حصّن يومك بالذكر، بدون تشتيت."
          canonical="https://azkar-daynight.lovable.app/"
        />
      )}
      {/* Ambient golden glow — adapts gently to day / night */}
      <div className="absolute inset-0 pointer-events-none overflow-hidden">
        {/* Primary halo (top) — background lives on a plain div so SSR markup matches hydration */}
        <motion.div
          aria-hidden
          animate={{ opacity: isLight ? 0.16 : 0.06 }}
          transition={{ duration: 2.5, ease: "easeInOut" }}
          className="absolute -top-32 left-1/2 -translate-x-1/2 w-[720px] h-[720px]"
        >
          <div
            className="w-full h-full rounded-full blur-[200px]"
            style={{
              background: isLight
                ? "radial-gradient(circle, hsl(var(--glow-gold) / 0.7) 0%, transparent 65%)"
                : "radial-gradient(circle, hsl(var(--primary) / 0.55) 0%, transparent 70%)",
            }}
          />
        </motion.div>
        {/* Soft warm wash (bottom) */}
        <motion.div
          aria-hidden
          animate={{ opacity: isLight ? 0.10 : 0.035 }}
          transition={{ duration: 2.5, ease: "easeInOut", delay: 0.2 }}
          className="absolute -bottom-40 left-1/4 w-[520px] h-[520px]"
        >
          <div
            className="w-full h-full rounded-full blur-[180px]"
            style={{
              background: isLight
                ? "radial-gradient(circle, hsl(var(--glow-soft) / 0.6) 0%, transparent 70%)"
                : "radial-gradient(circle, hsl(var(--glow-soft) / 0.7) 0%, transparent 70%)",
            }}
          />
        </motion.div>
        {/* Subtle accent (side) */}
        <motion.div
          aria-hidden
          animate={{ opacity: isLight ? 0.07 : 0.025 }}
          transition={{ duration: 3, ease: "easeInOut", delay: 0.4 }}
          className="absolute top-1/2 right-0 -translate-y-1/2 w-[380px] h-[380px]"
        >
          <div
            className="w-full h-full rounded-full blur-[160px]"
            style={{
              background: "radial-gradient(circle, hsl(var(--glow-gold) / 0.4) 0%, transparent 70%)",
            }}
          />
        </motion.div>
      </div>

      {/* شاشة تهدئة قصيرة قبل ظهور الأذكار */}
      <AnimatePresence>
        {!isReady && (
          <motion.div
            key="calming-intro"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.6, ease: "easeOut" }}
            className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-8 bg-background"
            aria-hidden="true"
          >
            {/* دائرة تتنفس بهدوء */}
            <motion.div
              className="relative w-28 h-28 rounded-full"
              style={{
                background:
                  "radial-gradient(circle, hsl(var(--primary) / 0.18) 0%, transparent 70%)",
              }}
              animate={{ scale: [1, 1.08, 1], opacity: [0.6, 0.95, 0.6] }}
              transition={{ duration: 2.4, ease: "easeInOut", repeat: Infinity }}
            >
              <div className="absolute inset-3 rounded-full border border-primary/25" />
              <div className="absolute inset-7 rounded-full bg-primary/10" />
            </motion.div>

            {/* عناصر skeleton هادئة */}
            <div className="flex flex-col items-center gap-3 w-64">
              <div className="h-3 w-32 rounded-full bg-muted/40 animate-pulse" />
              <div className="h-2 w-48 rounded-full bg-muted/30 animate-pulse" />
              <div className="h-2 w-40 rounded-full bg-muted/20 animate-pulse" />
            </div>

            <motion.p
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ delay: 0.3, duration: 0.8 }}
              className="font-amiri text-primary/40 text-sm tracking-wide"
            >
              لحظة سكون…
            </motion.p>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {isReady && (
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 1, ease: "easeOut" }}
            className="relative z-10 flex flex-col items-center w-full flex-1"
          >
            {/* Header */}
            <header className={`w-full px-4 sm:px-6 safe-area-top ${locked || mobileFocus ? "hidden" : "pt-4 sm:pt-6 pb-2"}`}>
              {/* H1 — مرئي على الصفحات المخصّصة (الصباح/المساء)، ومخفي بصريًا على الجذر */}
              {pageHeading ? (
                <motion.div
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 1, delay: 0.15 }}
                  className="mx-auto grid max-w-4xl grid-cols-[minmax(0,1fr)_auto] items-center gap-3"
                >
                  <div className="flex min-w-0 flex-col items-start gap-0.5">
                    <h1 className="font-amiri text-2xl text-foreground sm:text-3xl">
                      {pageHeading}
                    </h1>
                    {pageSubheading && (
                      <p className="font-naskh text-xs text-muted-foreground/70 sm:text-sm">
                        {pageSubheading}
                      </p>
                    )}
                    <p className="font-naskh text-[10px] text-muted-foreground/50">
                      تطبيق الذاكرين
                    </p>
                  </div>
                  {settingsToggle}
                </motion.div>
              ) : (
                <>
                  <h1 className="sr-only">
                    أذكار الصباح والمساء — تطبيق الذاكرين بصوت القارئ
                  </h1>
                  <motion.div
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 1, delay: 0.2 }}
                    className="mx-auto grid max-w-4xl grid-cols-[minmax(0,1fr)_auto] items-center gap-3"
                  >
                    <div className="min-w-0 text-start" aria-hidden="true">
                      <p className="font-amiri text-2xl text-foreground sm:text-3xl">
                        الذاكرين
                      </p>
                      <p className="font-naskh text-[11px] text-muted-foreground/70">
                        حصّن يومك بذكر الله
                      </p>
                    </div>
                    {settingsToggle}
                  </motion.div>
                </>
              )}
            </header>
            <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
              {settingsAnnounce}
            </div>

            {/* Header chrome — hidden in Focus Mode */}
            <AnimatePresence initial={false}>
              {!focusMode && !locked && (
                <motion.div
                  key="chrome"
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: "auto" }}
                  exit={{ opacity: 0, height: 0 }}
                  transition={{ duration: 0.5, ease: "easeInOut" }}
                  className="w-full overflow-hidden"
                >
                  {/* Top controls: font size + accessibility + reminders + theme */}
                  <AnimatePresence initial={false}>
                    {settingsOpen && (
                      <motion.div
                        key="settings"
                        id="reading-settings"
                        ref={settingsPanelRef}
                        role="region"
                        aria-label="إعدادات القراءة"
                        initial={{ opacity: 0, height: 0 }}
                        animate={{ opacity: 1, height: "auto" }}
                        exit={{ opacity: 0, height: 0 }}
                        transition={{ duration: 0.35, ease: "easeInOut" }}
                        className="mx-auto flex w-full max-w-4xl flex-col items-center gap-2 px-4 pt-1.5 pb-2"
                      >
                        <div role="group" aria-label="تنسيق القراءة" className="flex w-full flex-wrap items-center justify-center gap-2 border-b border-border/30 pb-2">
                          <FontSizeControl />
                          <ArabicFontControl />
                          <LargeReadToggle />
                        </div>
                        <div role="group" aria-label="خيارات إضافية" className="flex w-full flex-wrap items-center justify-center gap-2">
                          <AccessibilityToggle />
                          <ReminderSettings />
                          <ThemeToggle />
                          <Link to="/azkar-baad-salah" className="min-h-11 rounded-full border border-border/50 px-3 py-2 font-naskh text-xs text-muted-foreground hover:text-primary inline-flex items-center">أذكار أخرى</Link>
                        </div>
                        <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 border-t border-border/25 pt-1.5">
                          <div className="flex items-center gap-2">
                            <Switch
                              id="resume-last-dhikr"
                              checked={resumeEnabled}
                              onCheckedChange={toggleResume}
                              aria-label="الاستئناف من آخر ذكر"
                              title="عند التفعيل يعود التطبيق لآخر ذكر توقفت عنده بعد إغلاق الصفحة أو إعادة تحميلها"
                            />
                            <label htmlFor="resume-last-dhikr" className="font-naskh text-[11px] text-muted-foreground">
                              {resumeEnabled ? "الاستئناف مفعّل" : "الاستئناف متوقف"}
                            </label>
                          </div>
                          {(morningState.index > 0 || morningState.rep > 0 || morningState.completed ||
                            eveningState.index > 0 || eveningState.rep > 0 || eveningState.completed) && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={resetProgress}
                              className="font-naskh text-[11px] text-muted-foreground/80 hover:text-foreground"
                            >
                              نَسخ التقدم
                            </Button>
                          )}
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>

                  {/* Tab switcher */}
                  <nav
                    className="mx-auto flex w-full max-w-sm items-center justify-center gap-1 rounded-full border border-border/40 bg-secondary/20 p-1"
                    aria-label="اختر نوع الأذكار"
                  >
                    <TabButton
                      active={activeTab === "morning"}
                      onClick={() => enterFocus("morning")}
                      icon="morning"
                      label="الصباح"
                    />
                    <TabButton
                      active={activeTab === "evening"}
                      onClick={() => enterFocus("evening")}
                      icon="evening"
                      label="المساء"
                    />
                  </nav>

                </motion.div>
              )}
            </AnimatePresence>

            {/* Swipeable session content */}
            <main
              ref={lockRef}
              tabIndex={locked ? -1 : undefined}
              role={locked ? "dialog" : undefined}
              aria-modal={locked ? true : undefined}
              aria-label={
                locked
                  ? `وضع التركيز المُقفل — ${activeTab === "morning" ? "أذكار الصباح" : "أذكار المساء"}. اضغط Escape مرتين للخروج.`
                  : undefined
              }
              className="flex-1 min-h-0 w-full flex flex-col overflow-hidden outline-none"
              onPointerDownCapture={collapseOnRead}
            >
              <SwipeableContent
                activeTab={activeTab}
                onTabChange={setActiveTab}
                focusMode={focusMode}
                locked={locked}
                onToggleLock={() => {
                  setFocusMode(true);
                  setLocked((v) => !v);
                }}
                onExitFocus={() => setFocusMode(false)}
                onResetProgress={resetProgress}
                morningState={morningState}
                eveningState={eveningState}
                setMorningState={setMorningState}
                setEveningState={setEveningState}
              />
              {/* تلميح الخروج المتعمّد — يظهر بعد أول ضغطة Escape */}
              <div aria-live="polite" role="status" className="sr-only">
                {exitHintVisible ? "اضغط Escape مرة أخرى للخروج من وضع التركيز المُقفل" : ""}
              </div>
              <AnimatePresence>
                {locked && exitHintVisible && (
                  <motion.p
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: 8 }}
                    transition={{ duration: 0.3 }}
                    aria-hidden="true"
                    className="pointer-events-none fixed bottom-6 left-1/2 -translate-x-1/2 z-50 rounded-full border border-border/50 bg-background/90 px-4 py-2 text-[11px] font-naskh text-muted-foreground backdrop-blur-sm"
                  >
                    اضغط Escape مرة أخرى للخروج
                  </motion.p>
                )}
              </AnimatePresence>
            </main>

            {/* Footer */}
            <footer className={`px-6 pb-4 safe-area-bottom text-center ${locked ? "hidden" : focusMode ? "hidden sm:block" : ""}`}>
              <motion.p
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ duration: 1, delay: 2 }}
                className="font-amiri text-primary/25 text-sm leading-relaxed"
              >
                ﴿فَاذْكُرُونِي أَذْكُرْكُمْ﴾
              </motion.p>
              <motion.p
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ duration: 1, delay: 2.5 }}
                className="font-naskh text-[10px] text-muted-foreground/20 mt-1.5"
              >
                الأصوات من{" "}
                <a
                  href="https://alazkar.today/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline hover:text-muted-foreground/40 transition-colors"
                >
                  أذكار اليوم
                </a>
              </motion.p>
            </footer>
          </motion.div>
        )}
      </AnimatePresence>

      {/* إشعار هادئ بالاستئناف التلقائي — بلا نوافذ ولا قوائم */}
      <AnimatePresence>
        {resumedNotice && !locked && (
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 8 }}
            transition={{ duration: 0.5, ease: "easeOut" }}
            role="status"
            aria-live="polite"
            className="fixed bottom-5 left-1/2 -translate-x-1/2 z-40 flex items-center gap-3
              glass-surface border border-primary/20 rounded-full px-4 py-2 shadow-lg"
          >
            <span className="font-naskh text-xs text-muted-foreground/80">
              {`تم استئناف جلستك من الذكر ${((resumedNotice === "morning" ? morningState : eveningState).index) + 1}`}
            </span>
            <button
              onClick={() => {
                startOverActiveTab();
                setResumedNotice(null);
              }}
              className="font-naskh text-xs text-primary hover:text-primary/80 transition-colors"
            >
              من البداية
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

function TabButton({ active, onClick, icon, label }: { active: boolean; onClick: () => void; icon: "morning" | "evening"; label: string }) {
  return (
    <Button
      type="button"
      variant="ghost"
      onClick={onClick}
      aria-pressed={active}
      className={`relative flex min-h-11 flex-1 items-center justify-center gap-2 rounded-full border px-4 font-naskh text-sm transition-all duration-200 ${
        active
          ? "border-primary/25 bg-primary/10 text-primary"
          : "border-transparent text-muted-foreground hover:bg-secondary/50 hover:text-foreground"
      }`}
      aria-current={active ? "page" : undefined}
    >
      <span aria-hidden="true">{icon === "morning" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}</span>
      <span>{label}</span>
    </Button>
  );
}

function SwipeableContent({
  activeTab,
  onTabChange,
  focusMode,
  locked,
  onToggleLock,
  onExitFocus,
  onResetProgress,
  morningState,
  eveningState,
  setMorningState,
  setEveningState,
}: {
  activeTab: SessionType;
  onTabChange: (tab: SessionType) => void;
  focusMode: boolean;
  locked: boolean;
  onToggleLock: () => void;
  onExitFocus: () => void;
  onResetProgress: () => void;
  morningState: SessionState;
  eveningState: SessionState;
  setMorningState: React.Dispatch<React.SetStateAction<SessionState>>;
  setEveningState: React.Dispatch<React.SetStateAction<SessionState>>;
}) {
  const state = activeTab === "morning" ? morningState : eveningState;
  const setState = activeTab === "morning" ? setMorningState : setEveningState;

  return (
    <div className="flex-1 min-h-0 w-full flex flex-col overflow-hidden">
      <InlineSession
        type={activeTab}
        state={state}
        setState={setState}
        focusMode={focusMode}
        locked={locked}
        onToggleLock={onToggleLock}
        onExitFocus={onExitFocus}
        onResetProgress={onResetProgress}
        onTabChange={locked ? undefined : onTabChange}
      />
    </div>
  );
}

function InlineSession({
  type,
  state,
  setState,
  focusMode,
  locked,
  onToggleLock,
  onExitFocus,
  onResetProgress,
  onTabChange,
}: {
  type: SessionType;
  state: SessionState;
  setState: React.Dispatch<React.SetStateAction<SessionState>>;
  focusMode?: boolean;
  locked?: boolean;
  onToggleLock?: () => void;
  onExitFocus?: () => void;
  onResetProgress?: () => void;
  onTabChange?: ((tab: SessionType) => void) | undefined;
}) {
  const adhkarList = useMemo(
    () => (type === "morning" ? getMorningAdhkar() : getEveningAdhkar()),
    [type]
  );
  const { scale: fontScale } = useFontScale();
  const isMobile = useIsMobile();
  const mobileFocus = !!focusMode && isMobile;

  const currentIndex = state.index;
  const currentRep = state.rep;
  const isCompleted = state.completed;
  const [showFadl, setShowFadl] = useState(false);
  const [direction, setDirection] = useState(1);
  const scrollRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLParagraphElement>(null);

  // ملاءمة الذكر لأي شاشة: يُصغَّر النص تدريجيًا حتى يتسع دون تمرير.
  useEffect(() => {
    const box = scrollRef.current;
    if (!box) return;
    let raf = 0;
    const fit = () => {
      const el = textRef.current;
      if (!el) return;
      let f = 1;
      el.style.transition = "none";
      el.style.setProperty("--dhikr-fit", "1");
      while (box.scrollHeight > box.clientHeight + 1 && f > 0.45) {
        f = Math.round((f - 0.05) * 100) / 100;
        el.style.setProperty("--dhikr-fit", String(f));
      }
      void box.offsetHeight; // flush before restoring the transition
      el.style.transition = "";
    };
    const schedule = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(fit); };
    const t = window.setTimeout(schedule, 60);
    const ro = new ResizeObserver(schedule);
    ro.observe(box);
    return () => { clearTimeout(t); cancelAnimationFrame(raf); ro.disconnect(); };
  });
  const lastTabSwitchAt = useRef<number>(0);
  const [confirmRestart, setConfirmRestart] = useState(false);

  // Reset transient UI (fadl/direction) when switching tabs
  useEffect(() => {
    setShowFadl(false);
    setDirection(1);
  }, [type]);

  const currentDhikr: Dhikr | undefined = adhkarList[currentIndex];

  // Prefetch the audio of the dhikr we resumed at (and its neighbours) first,
  // so the exact resume point is playable offline immediately. We also warm an
  // <audio> element for the current and next dhikr so the first play starts
  // instantly instead of waiting on decode.
  useEffect(() => {
    const near = [
      adhkarList[currentIndex]?.audio,
      adhkarList[currentIndex + 1]?.audio,
      adhkarList[currentIndex - 1]?.audio,
    ];
    const controller = prefetchSessionAudio(near, 2, { immediate: true });
    return () => {
      controller.abort();
    };
  }, [adhkarList, currentIndex]);


  // Then prefetch the rest of the session in the background at idle time with
  // limited concurrency; aborts on tab change / unmount to save bandwidth.
  useEffect(() => {
    const controller = prefetchSessionAudio(adhkarList.map((d) => d.audio));
    return () => controller.abort();
  }, [adhkarList]);



  // Scroll to top when dhikr changes
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  }, [currentIndex, type]);

  const handleRepComplete = () => {
    if (!currentDhikr) return;
    const newRep = currentRep + 1;
    if (newRep >= currentDhikr.count) {
      if (currentDhikr.fadl) {
        setShowFadl(true);
      } else {
        moveToNext();
      }
    } else {
      setState((s) => ({ ...s, rep: newRep }));
    }
  };

  const moveToNext = () => {
    setShowFadl(false);
    if (currentIndex + 1 >= adhkarList.length) {
      setState((s) => ({ ...s, completed: true }));
    } else {
      setDirection(1);
      setState((s) => ({ ...s, index: s.index + 1, rep: 0 }));
    }
  };

  const handleSkip = () => {
    setShowFadl(false);
    if (currentIndex + 1 >= adhkarList.length) {
      setState((s) => ({ ...s, completed: true }));
    } else {
      setDirection(1);
      setState((s) => ({ ...s, index: s.index + 1, rep: 0 }));
    }
  };

  const handlePrev = () => {
    if (currentIndex === 0) return;
    setShowFadl(false);
    setDirection(-1);
    setState((s) => ({ ...s, index: s.index - 1, rep: 0 }));
  };

  const canGoPrev = currentIndex > 0;

  const handleRestart = () => {
    setShowFadl(false);
    setState({ index: 0, rep: 0, completed: false });
  };

  // Keyboard shortcuts: Arrow keys for navigation between adhkar.
  // RTL-aware: ArrowRight goes to previous (visual right = earlier in RTL),
  //            ArrowLeft goes to next (visual left = later in RTL).
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Ignore when typing in inputs/textareas/contenteditable
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.altKey || e.ctrlKey || e.metaKey) return;

      if (e.key === "ArrowRight") {
        e.preventDefault();
        if (canGoPrev) handlePrev();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        handleSkip();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentIndex, adhkarList.length]);

  if (isCompleted) {
    return <InlineCompletion sessionType={type} onRestart={handleRestart} />;
  }

  if (!currentDhikr) return null;

  const isHighCount = currentDhikr.count >= 10;
  const progress = ((currentIndex) / adhkarList.length) * 100 + (currentRep / currentDhikr.count / adhkarList.length) * 100;
  const sessionLabel = type === "morning" ? "أذكار الصباح" : "أذكار المساء";

  // Two-tier swipe gesture (RTL-aware) with smarter classification:
  //  • Short/medium horizontal swipe → navigate adhkar (prev/next)
  //  • Long swipe (>= TAB_THRESHOLD) AND clear horizontal intent → switch morning/evening tab
  // Filtering rules to avoid accidental tab switches:
  //   - Must be predominantly horizontal (|dx| > |dy| * AXIS_RATIO)
  //   - Must exceed BOTH a distance AND velocity floor for tab switch
  //   - Tab switches are debounced (TAB_COOLDOWN_MS) to prevent rapid double-fires
  //   - Very slow drags (low velocity) never trigger tab switch even if long
  const handleSwipe = (_: unknown, info: PanInfo) => {
    const ADHKAR_THRESHOLD = 60;
    const ADHKAR_VELOCITY_MIN = 120; // ignore micro/accidental drags
    const TAB_THRESHOLD = 220;        // raised: avoid accidental tab switch
    const TAB_VELOCITY_MIN = 500;     // must be a deliberate flick
    const AXIS_RATIO = 1.6;           // horizontal must dominate vertical clearly
    const TAB_COOLDOWN_MS = 700;

    const dx = info.offset.x;
    const dy = info.offset.y;
    const vx = info.velocity.x;
    const absDx = Math.abs(dx);
    const absDy = Math.abs(dy);
    const absVx = Math.abs(vx);

    // Reject mostly-vertical or diagonal-ish gestures (likely scroll intent)
    if (absDx < absDy * AXIS_RATIO) return;

    // Reject tiny/slow accidental drags entirely
    if (absDx < ADHKAR_THRESHOLD && absVx < ADHKAR_VELOCITY_MIN) return;

    // Tab switch requires BOTH long distance AND meaningful velocity
    const wantsTabSwitch =
      onTabChange &&
      absDx >= TAB_THRESHOLD &&
      absVx >= TAB_VELOCITY_MIN;

    if (wantsTabSwitch) {
      const now = Date.now();
      if (now - lastTabSwitchAt.current < TAB_COOLDOWN_MS) return; // debounce
      lastTabSwitchAt.current = now;
      // RTL: swipe right (positive) → previous tab (morning); left → evening
      onTabChange(dx > 0 ? "morning" : "evening");
      return;
    }

    if (absDx >= ADHKAR_THRESHOLD) {
      if (dx > 0) {
        if (canGoPrev) handlePrev();
      } else {
        handleSkip();
      }
    }
  };

  return (
    <motion.div
      className="flex flex-col flex-1 min-h-0 h-full touch-pan-y"
      drag="x"
      dragConstraints={{ left: 0, right: 0 }}
      dragElastic={0.15}
      onDragEnd={handleSwipe}
    >
      {/* Screen-reader live announcement: position, dhikr text, remaining repetitions */}
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {showFadl
          ? `فضل الذكر: ${currentDhikr.fadl ?? ""}`
          : `${sessionLabel}. الذكر ${currentIndex + 1} من ${adhkarList.length}. ${currentDhikr.content}. ${
              currentDhikr.count > 1
                ? `التكرار ${currentRep + 1} من ${currentDhikr.count}، تبقّى ${currentDhikr.count - currentRep}.`
                : "مرة واحدة."
            }`}
      </div>
      {/* Screen-reader guide for the ordered controls inside focus mode */}
      <p id="focus-sr-guide" className="sr-only">
        {locked
          ? "وضع التركيز المُقفل. ترتيب العناصر: نص الذكر، ثم زر الاستماع، ثم الذكر السابق، ثم عدّاد التسبيح، ثم الذكر التالي. للخروج اضغط Escape مرتين."
          : "ترتيب العناصر: أدوات القراءة، ثم نص الذكر، ثم زر الاستماع، ثم الذكر السابق، ثم عدّاد التسبيح، ثم الذكر التالي."}
      </p>
      {/* Top bar — utilities row (font + a11y + focus controls + counter) */}
      <div
        role="group"
        aria-label="أدوات القراءة ووضع التركيز"
        aria-describedby="focus-sr-guide"
        className="flex items-center justify-between px-4 sm:px-6 pb-1.5 gap-2"
      >
        <div className={`flex items-center gap-1.5 min-w-0 ${locked || mobileFocus ? "hidden" : ""}`}>
          {focusMode && <FocusFontControl />}
          {focusMode && <AccessibilityToggle compact />}
          {canGoPrev && (
            <button
              onClick={() => setConfirmRestart(true)}
              aria-label="العودة لبداية الأذكار"
              title="من البداية"
              className="min-h-[32px] min-w-[32px] w-8 h-8 text-muted-foreground/50 hover:text-primary hover:border-primary/40 active:scale-90 transition-all text-sm rounded-full border border-border/40 bg-background/40 backdrop-blur-xs flex items-center justify-center touch-manipulation"
            >
              ↺
            </button>
          )}
        </div>

        <div className={`flex items-center gap-1.5 ${mobileFocus || locked ? "ms-auto" : ""}`}>
          {focusMode && !locked && onResetProgress && (
            <button
              onClick={onResetProgress}
              aria-label="نسخ التقدم"
              title="نَسخ التقدم"
              className="min-h-[36px] text-muted-foreground/40 hover:text-muted-foreground/70 transition-colors text-[11px] font-naskh px-2.5 py-1.5 rounded-full border border-border/30 touch-manipulation"
            >
              نَسخ
            </button>
          )}
          {onToggleLock && (
            <LockButton locked={!!locked} onToggle={onToggleLock} />
          )}
          {focusMode && !locked && onExitFocus && (
            <button
              onClick={onExitFocus}
              aria-label="خروج من وضع التركيز"
              className="min-h-[36px] min-w-[36px] text-muted-foreground/40 hover:text-muted-foreground/70 transition-colors text-base font-naskh px-2 py-1 rounded-full border border-border/30 flex items-center justify-center touch-manipulation"
            >
              ⌃
            </button>
          )}
        </div>
      </div>

      {/* Luxury progress — gold label + count + refined bar */}
      <div className="px-6">
        <div className="mx-auto w-full max-w-lg sm:max-w-2xl flex items-center justify-between mb-1.5 px-0.5">
          <span className="text-[10px] font-naskh text-primary/60 tracking-[0.2em] uppercase">
            {mobileFocus ? sessionLabel : "التقدّم"}
          </span>
          <span
            className="text-[10px] font-naskh text-primary/70 tabular-nums tracking-wider"
            aria-hidden="true"
            dir="ltr"
          >
            {currentIndex + 1} <span className="text-primary/30">/</span> {adhkarList.length}
          </span>
        </div>
        <div className="mx-auto w-full max-w-lg sm:max-w-2xl h-[3px] bg-border/25 rounded-full overflow-hidden">
          <motion.div
            className="h-full rounded-full bg-gradient-to-l from-primary/90 via-primary/70 to-primary/50 shadow-[0_0_10px_hsl(var(--primary)/0.35)]"
            animate={{ width: `${progress}%` }}
            transition={{ duration: 0.6, ease: "easeOut" }}
          />
        </div>
      </div>

      {/* Main content - scrollable */}
      <div ref={scrollRef} className="flex-1 flex flex-col items-center justify-center px-5 sm:px-6 py-3 overflow-y-auto scrollbar-hide">
        <AnimatePresence mode="wait" custom={direction}>
          {showFadl ? (
            <DhikrFadl key="fadl" fadl={currentDhikr.fadl} onContinue={moveToNext} />
          ) : (
            <motion.div
              key={type + "-" + currentDhikr.id + "-" + currentIndex}
              custom={direction}
              initial={{ opacity: 0, x: direction * 40 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: direction * -40 }}
              transition={{ duration: 0.5, ease: "easeOut" }}
              className="w-full max-w-lg sm:max-w-2xl lg:max-w-3xl flex flex-col items-center gap-5 sm:gap-6"
            >
              {/* Dhikr text — fluid, responsive sizing that adapts to screen + content length */}
              <div className="w-full text-center relative" role="group" aria-label={`نص الذكر ${currentIndex + 1} والاستماع إليه`}>
                <p
                  ref={textRef}
                  id="current-dhikr-text"
                  className="dhikr-text text-balance transition-[font-size] duration-300 mx-auto"
                  style={{
                    ["--dhikr-size" as string]:
                      `calc(${currentDhikr.content.length > 280
                        ? "clamp(0.95rem, 2.2vw + 0.55rem, 1.45rem)"
                        : currentDhikr.content.length > 180
                          ? "clamp(1.05rem, 2.5vw + 0.6rem, 1.7rem)"
                          : currentDhikr.content.length > 90
                            ? "clamp(1.15rem, 2.8vw + 0.65rem, 1.95rem)"
                            : "clamp(1.3rem, 3.2vw + 0.7rem, 2.3rem)"} * var(--dhikr-fit, 1))`,
                    ["--dhikr-leading" as string]:
                      currentDhikr.content.length > 180 ? "2.1" : "2.3",
                    maxWidth: "min(100%, 62ch)",
                  } as React.CSSProperties}
                >
                  {currentDhikr.content}
                </p>

                <SpeakButton {...(currentDhikr.audio ? { audioFile: currentDhikr.audio } : {})} />
              </div>

              {/* Count description badge */}
              {currentDhikr.count > 1 && (
                <motion.span
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  className="text-[11px] font-naskh text-muted-foreground/40 bg-muted/30 px-3 py-1 rounded-full border border-border/30"
                >
                  {currentDhikr.countDescription}
                </motion.span>
              )}

              {/* Central interaction row — Prev · Breathing Circle · Skip (luxury balanced layout) */}
              <div
                role="group"
                aria-label="التنقل بين الأذكار وعدّاد التسبيح: الذكر السابق، ثم العدّاد، ثم الذكر التالي"
                className="flex items-center justify-center gap-4 sm:gap-8 w-full pt-1"
              >
                <button
                  onClick={handlePrev}
                  disabled={!canGoPrev}
                  aria-label="الذكر السابق (سهم يمين)"
                  title="السابق — سهم يمين"
                  aria-keyshortcuts="ArrowRight"
                  className="group flex-shrink-0 min-h-[52px] min-w-[52px] w-13 h-13 sm:w-14 sm:h-14 rounded-2xl border border-border/40 bg-background/50 backdrop-blur-md text-muted-foreground/60 hover:text-primary hover:border-primary/40 hover:bg-primary/5 active:scale-90 disabled:opacity-25 disabled:cursor-not-allowed transition-all duration-300 flex items-center justify-center touch-manipulation shadow-xs"
                >
                  <svg aria-hidden="true" focusable="false" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="transition-transform group-active:translate-x-0.5">
                    <path d="M9 6l6 6-6 6" />
                  </svg>
                </button>

                <div className="flex-shrink-0">
                  <BreathingCircle
                    onComplete={handleRepComplete}
                    size={isMobile ? (isHighCount ? 120 : 134) : isHighCount ? 150 : 170}
                    currentRep={currentRep}
                    totalReps={currentDhikr.count}
                  />
                </div>

                <button
                  onClick={handleSkip}
                  aria-label="الذكر التالي (سهم يسار)"
                  title="التالي — سهم يسار"
                  aria-keyshortcuts="ArrowLeft"
                  className="group flex-shrink-0 min-h-[52px] min-w-[52px] w-13 h-13 sm:w-14 sm:h-14 rounded-2xl border border-primary/30 bg-primary/10 backdrop-blur-md text-primary hover:bg-primary hover:text-primary-foreground hover:border-primary active:scale-90 transition-all duration-300 flex items-center justify-center touch-manipulation shadow-[0_2px_12px_hsl(var(--primary)/0.15)]"
                >
                  <svg aria-hidden="true" focusable="false" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="transition-transform group-active:-translate-x-0.5">
                    <path d="M15 6l-6 6 6 6" />
                  </svg>
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Source — refined, centered, delicate divider */}
      {!mobileFocus && (
        <div className="px-6 pb-3 safe-area-bottom">
          <div className="mx-auto w-full max-w-lg sm:max-w-2xl flex items-center gap-3">
            <div className="flex-1 h-px bg-gradient-to-l from-transparent via-primary/20 to-transparent" />
            <p className="text-center text-[10px] text-muted-foreground/50 font-naskh leading-relaxed truncate">
              {currentDhikr.source}
            </p>
            <div className="flex-1 h-px bg-gradient-to-r from-transparent via-primary/20 to-transparent" />
          </div>
        </div>
      )}

      <AlertDialog open={confirmRestart} onOpenChange={setConfirmRestart}>
        <AlertDialogContent
          className="glass-surface border-primary/20 max-w-sm rounded-2xl
            duration-500 ease-out
            data-[state=open]:animate-in data-[state=closed]:animate-out
            data-[state=open]:fade-in-0 data-[state=closed]:fade-out-0
            data-[state=open]:zoom-in-[0.98] data-[state=closed]:zoom-out-[0.98]
            data-[state=open]:slide-in-from-top-[2%] data-[state=closed]:slide-out-to-top-[2%]
            [&~div[data-state]]:!duration-500"
        >
          <AlertDialogHeader>
            <AlertDialogTitle className="font-amiri text-xl text-center text-primary">
              العودة لبداية الأذكار؟
            </AlertDialogTitle>
            <AlertDialogDescription className="font-naskh text-center text-muted-foreground/80 leading-relaxed">
              سيتم إعادة التقدّم الحالي إلى أوّل ذكر. هل تودّ المتابعة؟
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="sm:justify-center gap-2">
            <AlertDialogCancel className="font-naskh rounded-full border-border/40">
              تراجع
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={handleRestart}
              className="font-naskh rounded-full bg-primary text-primary-foreground hover:bg-primary/90"
            >
              نعم، ابدأ من جديد
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </motion.div>
  );
}

function InlineCompletion({
  sessionType,
  onRestart,
}: {
  sessionType: SessionType;
  onRestart: () => void;
}) {
  const [showContent, setShowContent] = useState(false);
  const isMorning = sessionType === "morning";

  useEffect(() => {
    const timer = setTimeout(() => setShowContent(true), 800);
    return () => clearTimeout(timer);
  }, []);

  return (
    <div className="flex-1 flex items-center justify-center p-6">
      <motion.div
        initial={{ opacity: 0, scale: 0.5 }}
        animate={{ opacity: 0.12, scale: 1.5 }}
        transition={{ duration: 2, ease: "easeOut" }}
        className="absolute w-64 h-64 rounded-full bg-primary blur-[100px]"
      />

      <motion.div
        initial={{ opacity: 0, y: 30 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 1, delay: 0.3, ease: "easeOut" }}
        className="relative text-center flex flex-col items-center gap-8 max-w-sm"
      >
        <motion.div
          initial={{ scale: 0 }}
          animate={{ scale: 1 }}
          transition={{ duration: 0.8, delay: 0.5, type: "spring", damping: 12 }}
          className="w-20 h-20 rounded-full border-2 border-primary/30 flex items-center justify-center bg-primary/5"
        >
          <motion.svg
            width="32" height="32" viewBox="0 0 24 24" fill="none"
            initial={{ pathLength: 0, opacity: 0 }}
            animate={{ pathLength: 1, opacity: 1 }}
            transition={{ duration: 1, delay: 1.2 }}
          >
            <motion.path
              d="M5 13l4 4L19 7"
              stroke="hsl(var(--primary))"
              strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
              initial={{ pathLength: 0 }}
              animate={{ pathLength: 1 }}
              transition={{ duration: 0.8, delay: 1.2 }}
            />
          </motion.svg>
        </motion.div>

        <div className="space-y-4">
          <h2 className="font-amiri text-2xl text-foreground">
            {isMorning ? "أتممت أذكار الصباح" : "أتممت أذكار المساء"}
          </h2>
          <p className="font-naskh text-sm text-muted-foreground/50">
            جعلها الله في ميزان حسناتك
          </p>

          {showContent && (
            <motion.p
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ duration: 1 }}
              className="font-amiri text-lg text-primary/70 leading-relaxed"
            >
              ﴿أَلَا بِذِكْرِ اللَّهِ تَطْمَئِنُّ الْقُلُوبُ﴾
            </motion.p>
          )}
        </div>

        <motion.button
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.5, delay: 2.5 }}
          onClick={onRestart}
          className="mt-6 px-6 py-2.5 rounded-full border border-primary/20 text-primary/70 hover:bg-primary/10 text-sm font-naskh transition-all duration-300"
        >
          إعادة الأذكار
        </motion.button>
      </motion.div>
    </div>
  );
}

const AUDIO_POS_KEY = "azkar-audio-position";
type AudioPos = { file: string; time: number; updatedAt: number };

function readAudioPos(file: string): number {
  try {
    const raw = localStorage.getItem(AUDIO_POS_KEY);
    if (!raw) return 0;
    const p = JSON.parse(raw) as AudioPos;
    // Only resume the same recording, within 12 hours.
    if (p.file !== file || Date.now() - p.updatedAt > 12 * 3600 * 1000) return 0;
    return typeof p.time === "number" && p.time > 0 ? p.time : 0;
  } catch {
    return 0;
  }
}
function writeAudioPos(file: string, time: number) {
  try {
    localStorage.setItem(AUDIO_POS_KEY, JSON.stringify({ file, time, updatedAt: Date.now() }));
  } catch {
    /* storage full / private mode */
  }
}
function clearAudioPos() {
  try {
    localStorage.removeItem(AUDIO_POS_KEY);
  } catch {
    /* ignore */
  }
}

function SpeakButton({ audioFile }: { audioFile?: string }) {
  const [isPlaying, setIsPlaying] = useState(false);
  const [resumeAt, setResumeAt] = useState(0);
  const [srAnnounce, setSrAnnounce] = useState("");
  const [playbackMessage, setPlaybackMessage] = useState("");
  const audioRef = useRef<HTMLAudioElement | null>(null);

  // Create the audio element without loading it ahead of the user's tap; iOS
  // Safari can block media requests that begin outside a direct interaction.
  useEffect(() => {
    setResumeAt(audioFile ? readAudioPos(audioFile) : 0);
    return () => {
      const a = audioRef.current;
      if (a) {
        if (audioFile && !a.ended && a.currentTime > 1) writeAudioPos(audioFile, a.currentTime);
        a.pause();
        audioRef.current = null;
      }
    };
  }, [audioFile]);

  // Persist the exact position on tab hide / browser close.
  useEffect(() => {
    const save = () => {
      const a = audioRef.current;
      if (a && audioFile && !a.ended && a.currentTime > 1) writeAudioPos(audioFile, a.currentTime);
    };
    window.addEventListener("pagehide", save);
    document.addEventListener("visibilitychange", save);
    return () => {
      window.removeEventListener("pagehide", save);
      document.removeEventListener("visibilitychange", save);
    };
  }, [audioFile]);

  if (!audioFile) return null;

  const handlePlay = () => {
    const current = audioRef.current;
    if (isPlaying && current) {
      current.pause();
      writeAudioPos(audioFile, current.currentTime);
      setResumeAt(current.currentTime);
      setIsPlaying(false);
      setPlaybackMessage("");
      setSrAnnounce(`تم إيقاف الصوت مؤقتًا عند ${fmt(current.currentTime)}.`);
      return;
    }

    const resuming = readAudioPos(audioFile) > 1;
    if (resuming) setSrAnnounce(`متابعة التشغيل من الموضع المحفوظ ${fmt(readAudioPos(audioFile))}.`);
    else setSrAnnounce("بدأ تشغيل صوت الذكر.");

    const audio = current ?? new Audio(resolveAudioUrl(audioFile));
    audioRef.current = audio;
    audio.preload = "none";
    setPlaybackMessage("");
    const start = readAudioPos(audioFile);
    const seek = () => {
      try {
        const duration = audio.duration;
        const canResume = start > 0 && (!Number.isFinite(duration) || start < duration - 0.5);
        audio.currentTime = canResume ? Math.max(0, start - 1) : 0;
      } catch {
        // Seeking is unavailable until metadata loads; playback still proceeds from the start.
      }
    };
    audio.addEventListener("loadedmetadata", seek, { once: true });

    let lastSave = 0;
    audio.ontimeupdate = () => {
      const now = Date.now();
      if (now - lastSave > 1000) {
        lastSave = now;
        writeAudioPos(audioFile, audio.currentTime);
      }
    };
    audio.onpause = () => {
      if (!audio.ended) writeAudioPos(audioFile, audio.currentTime);
      setIsPlaying(false);
    };
    audio.onplaying = () => setIsPlaying(true);
    audio.onended = () => {
      clearAudioPos();
      setResumeAt(0);
      setIsPlaying(false);
      setPlaybackMessage("");
      setSrAnnounce("انتهى تشغيل صوت الذكر.");
    };
    audio.onerror = () => {
      setIsPlaying(false);
      setPlaybackMessage("تعذّر تحميل التسجيل. تحقّق من اتصال الإنترنت ثم أعد المحاولة.");
      setSrAnnounce("تعذّر تشغيل الصوت.");
    };
    if (audio.readyState >= 1) seek();
    void audio.play().then(() => {
      setIsPlaying(true);
    }).catch((error: unknown) => {
      setIsPlaying(false);
      if (error instanceof DOMException && error.name === "NotAllowedError") {
        setPlaybackMessage("اضغط «استماع» مرة أخرى للسماح بالتشغيل في Safari.");
      } else {
        setPlaybackMessage("تعذّر تشغيل التسجيل. تحقّق من اتصال الإنترنت ثم أعد المحاولة.");
      }
      setSrAnnounce("تعذّر تشغيل الصوت. اضغط للاستماع مرة أخرى.");
    });
  };

  const handleReset = () => {
    const a = audioRef.current;
    if (a) {
      a.pause();
      try {
        a.currentTime = 0;
      } catch {
        /* ignore */
      }
    }
    clearAudioPos();
    setResumeAt(0);
    setIsPlaying(false);
    setSrAnnounce("أُعيد التسجيل من البداية ومُسح الموضع المحفوظ.");
  };

  const label = isPlaying ? "إيقاف مؤقت" : resumeAt > 1 ? "متابعة الاستماع" : "استماع";
  const fmt = (s: number) => {
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60);
    return `${m}:${sec.toString().padStart(2, "0")}`;
  };

  return (
    <div className="mt-3 mx-auto flex flex-col items-center gap-1">
      <div role="group" aria-label="التحكم في تشغيل صوت الذكر" className="flex items-center gap-2">
        <motion.button
          onClick={handlePlay}
          whileTap={{ scale: 0.9 }}
          className={`flex items-center gap-1.5 transition-colors duration-300 p-2 rounded-full ${
            isPlaying
              ? "text-primary/80 bg-primary/10"
              : "text-muted-foreground/35 hover:text-primary/60"
          }`}
          aria-label={`${label} — صوت الذكر`}
          aria-pressed={isPlaying}
        >
      {isPlaying ? (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <rect x="6" y="4" width="4" height="16" />
          <rect x="14" y="4" width="4" height="16" />
        </svg>
      ) : (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
          <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
        </svg>
      )}
          <span className="font-naskh text-[11px]">{label}</span>
        </motion.button>

        {resumeAt > 1 && !isPlaying && (
          <motion.button
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            onClick={handleReset}
            whileTap={{ scale: 0.9 }}
            className="flex items-center gap-1 transition-colors duration-300 p-2 rounded-full text-muted-foreground/35 hover:text-destructive/70"
            aria-label="إعادة التسجيل من البداية"
            title="مسح الموضع المحفوظ والبدء من أول التسجيل"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
              <path d="M3 3v5h5" />
            </svg>
            <span className="font-naskh text-[11px]">من البداية</span>
          </motion.button>
        )}
      </div>

      {resumeAt > 1 && !isPlaying && (
        <p className="font-naskh text-[10px] text-muted-foreground/30" role="status">
          توقفت عند {fmt(resumeAt)}
        </p>
      )}
      {playbackMessage && (
        <p className="font-naskh text-xs text-muted-foreground" role="status" aria-live="polite">
          {playbackMessage}
        </p>
      )}
      {/* إعلانات حالة التشغيل لقارئ الشاشة */}
      <div role="status" aria-live="assertive" aria-atomic="true" className="sr-only">
        {srAnnounce}
      </div>
    </div>
  );
}

export default Index;

// Accessibility toggle — enlarges Arabic typography & opens line spacing
function AccessibilityToggle({ compact = false }: { compact?: boolean }) {
  const { a11yMode, toggle } = useAccessibility();
  const size = compact ? "w-7 h-7 text-[13px]" : "w-9 h-9 text-base";

  return (
    <button
      onClick={toggle}
      aria-pressed={a11yMode}
      aria-label={a11yMode ? "إيقاف وضع إمكانية الوصول" : "تشغيل وضع إمكانية الوصول"}
      title={a11yMode ? "وضع إمكانية الوصول مُفعّل" : "وضع إمكانية الوصول"}
      className={`${size} rounded-full border flex items-center justify-center font-naskh transition-all duration-300 ${
        a11yMode
          ? "border-primary/40 bg-primary/10 text-primary shadow-[0_0_10px_hsl(var(--primary)/0.15)]"
          : "border-border/40 text-muted-foreground/50 hover:text-primary hover:border-primary/30"
      }`}
    >
      <span aria-hidden className="leading-none">ﺍ+</span>
    </button>
  );
}

/**
 * زر قفل وضع التركيز.
 * • عند القفل: يخفي كل القوائم والمخارج ويمنع تمرير الصفحة.
 * • للخروج: ضغطة مطوّلة (٩٠٠ مللي) أو Escape مرتين — حتى لا يخرج بالخطأ.
 * يعتمد أحجام لمس ٤٤ بكسل ويحترم إعدادات التباين وحجم الخط.
 */
function LockButton({ locked, onToggle }: { locked: boolean; onToggle: () => void }) {
  const HOLD_MS = 900;
  const [holding, setHolding] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setHolding(false);
  };

  const buzz = () => {
    try {
      navigator.vibrate?.(12);
    } catch {
      // ignore
    }
  };

  const startHold = () => {
    if (!locked) return;
    setHolding(true);
    timer.current = setTimeout(() => {
      clear();
      buzz();
      onToggle();
    }, HOLD_MS);
  };

  useEffect(() => clear, []);

  return (
    <button
      type="button"
      aria-pressed={locked}
      aria-label={
        locked
          ? "وضع التركيز المُقفل مُفعّل — اضغط مطوّلًا أو Escape مرتين للخروج"
          : "تفعيل وضع التركيز المُقفل — إخفاء كل القوائم ومنع التمرير"
      }
      title={locked ? "اضغط مطوّلًا للخروج" : "وضع التركيز المُقفل"}
      onClick={() => {
        if (locked) return; // الخروج يحتاج ضغطة مطوّلة
        buzz();
        onToggle();
      }}
      onPointerDown={startHold}
      onPointerUp={clear}
      onPointerLeave={clear}
      onPointerCancel={clear}
      onKeyDown={(e) => {
        if (locked && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          if (!timer.current) startHold();
        }
      }}
      onKeyUp={clear}
      className={`relative min-h-11 min-w-11 rounded-full border flex items-center justify-center text-sm font-naskh transition-all duration-300 touch-manipulation overflow-hidden ${
        locked
          ? "border-primary/50 bg-primary/10 text-primary shadow-[0_0_12px_hsl(var(--primary)/0.18)]"
          : "border-border/40 text-muted-foreground/50 hover:text-primary hover:border-primary/30"
      }`}
    >
      <span
        aria-hidden
        className={`absolute inset-x-0 bottom-0 bg-primary/25 transition-[height] ease-linear ${holding ? "h-full" : "h-0"}`}
        style={{ transitionDuration: holding ? `${HOLD_MS}ms` : "150ms" }}
      />
      <span aria-hidden className="relative leading-none">
        {locked ? "🔒" : "🔓"}
      </span>
    </button>
  );
}

// Inline, minimal font-size control for Focus Mode
function FocusFontControl() {
  const { scale, increase, decrease, reset, canIncrease, canDecrease } = useFontScale();
  const percent = Math.round(scale * 100);

  const withFeedback = (fn: () => void) => () => {
    if (typeof navigator !== "undefined" && "vibrate" in navigator) {
      try { navigator.vibrate(10); } catch {}
    }
    fn();
  };

  return (
    <div
      className="flex items-center gap-0.5 rounded-full border border-border/30 bg-background/40 backdrop-blur-xs px-0.5 touch-manipulation relative z-20"
      role="group"
      aria-label="ضبط حجم الخط"
      onPointerDown={(e) => e.stopPropagation()}
      onPointerDownCapture={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        onClick={withFeedback(decrease)}
        disabled={!canDecrease}
        aria-label="تصغير الخط"
        className="w-9 h-9 sm:w-6 sm:h-6 rounded-full flex items-center justify-center text-muted-foreground/70 hover:text-primary active:bg-primary/20 active:scale-90 active:text-primary disabled:opacity-25 disabled:cursor-not-allowed transition-all duration-150 text-sm sm:text-xs font-naskh touch-manipulation"
      >
        ﺍ
      </button>
      <button
        type="button"
        onClick={withFeedback(reset)}
        aria-label={`الحجم الحالي ${percent}٪ — اضغط للإرجاع`}
        className="font-naskh text-[11px] sm:text-[10px] tabular-nums text-muted-foreground/70 hover:text-primary active:scale-90 active:text-primary transition-all duration-150 min-w-[32px] sm:min-w-[26px] text-center px-1 py-2 sm:py-0 touch-manipulation"
      >
        {percent}٪
      </button>
      <button
        type="button"
        onClick={withFeedback(increase)}
        disabled={!canIncrease}
        aria-label="تكبير الخط"
        className="w-9 h-9 sm:w-6 sm:h-6 rounded-full flex items-center justify-center text-muted-foreground/70 hover:text-primary active:bg-primary/20 active:scale-90 active:text-primary disabled:opacity-25 disabled:cursor-not-allowed transition-all duration-150 text-lg sm:text-base font-naskh touch-manipulation"
      >
        ﺍ
      </button>
    </div>
  );
}
