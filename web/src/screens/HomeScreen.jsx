import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import {
  GoogleAuthProvider,
  linkWithCredential,
  linkWithPopup,
  createUserWithEmailAndPassword,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  updateProfile,
} from 'firebase/auth';
import { collection, getDocs, query, where } from 'firebase/firestore';
import { accountName, authErrorMessage, publicName } from '../account';
import { NICKNAME_TAKEN, cleanNickname, nicknameAvailable, nicknameProblem, savePendingNickname } from '../nickname';
import NicknameField from '../NicknameField';
import { clearPendingLink, pendingLink, providerIds, rememberLinkFromError } from '../linking';
import { enterFullscreen } from '../fullscreen';
import { auth, db } from '../firebase';
import { loadLocalScores } from '../localScores';
import { rowDayKey } from '../dailyScore';
import { israelDateKey, resolveStartTitle } from '../wikipedia';
import { prefetchDailyDoc, readDailyDoc } from '../dailyDoc';
import { prefetchDailyStart } from '../dailyStart';
import Stage from '../Stage';
import IntroAlert, { claimIntroThisSession, introSeen, markIntroSeen } from './IntroAlert';
import FreePlayChooser from './FreePlayChooser';
import { noteKnownGames } from '../gameCount';
import { shareApp } from '../share';
import { InfoLinks, PageLink } from '../InfoLinks';
import { useTheme } from '../ThemeButton';
import { formatDuration, formatScoreDate, timestampMillis } from '../time';

const DeleteAccountDialog = lazy(() => import('./DeleteAccountDialog'));

// One quiet line in the footer, for everyone who plays (with an account or as a guest).
function ConsentNote({ onOpenPage }) {
  return (
    <p className="consent-note">
      כשמשחקים באתר, מסכימים ל<PageLink page="terms" onOpen={onOpenPage}>תנאי השימוש</PageLink>
      {' '}ול<PageLink page="privacy" onOpen={onOpenPage}>מדיניות הפרטיות</PageLink>.
    </p>
  );
}

function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

// Today's daily result (Israel date). Older rows may hold more than one; the best one counts.
function dailyScores(rows) {
  const today = israelDateKey(new Date());
  const best = rows
    .filter((row) => row.mode !== 'free' && !row.gaveUp && rowDayKey(row) === today)
    .sort((a, b) => (Number(a.pagesVisited) - Number(b.pagesVisited))
      || (Number(a.timeTaken) - Number(b.timeTaken))
      || (timestampMillis(a.timestamp) - timestampMillis(b.timestamp)))[0];
  return best ? [best] : [];
}

async function loadPersonalScores(uid) {
  const snapshot = await getDocs(query(collection(db, 'scores'), where('uid', '==', uid)));
  return snapshot.docs.map((entry) => ({ id: entry.id, ...entry.data() }));
}

function ShareIcon() {
  return (
    <svg className="sun-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path
        d="M12 14.5V3.5M8.2 7.2 12 3.4l3.8 3.8M8.5 10.5H7a1.6 1.6 0 0 0-1.6 1.6v7.3A1.6 1.6 0 0 0 7 21h10a1.6 1.6 0 0 0 1.6-1.6v-7.3a1.6 1.6 0 0 0-1.6-1.6h-1.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// Invites a friend: the share sheet where there is one, otherwise the link is copied and a short
// note shows under the button.
function ShareAppButton() {
  const [note, setNote] = useState('');
  const timerRef = useRef(0);
  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  async function share() {
    const outcome = await shareApp();
    if (outcome !== 'copied' && outcome !== 'failed') return;
    setNote(outcome === 'copied' ? 'הקישור הועתק' : 'לא הצלחנו להעתיק');
    window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setNote(''), 2500);
  }

  return (
    <span className="corner-share">
      <button className="sun-button" type="button" aria-label="שתפו את WikiWiki" title="שתפו את WikiWiki" onClick={share}>
        <ShareIcon />
      </button>
      <span className="corner-note" role="status" aria-live="polite">{note}</span>
    </span>
  );
}

// Opens the short explanation of the game (the same alert that greets the player once a day).
function HelpButton({ onClick }) {
  return (
    <button className="sun-button help-button" type="button" aria-label="הסבר על המשחק" title="הסבר על המשחק" onClick={onClick}>
      <span aria-hidden="true">?</span>
    </button>
  );
}

export default function HomeScreen({ user, redirectError, onStart, onFreePlay, onTutorial, onLeaderboard, onDesk, onOpenPage }) {
  const theme = useTheme();
  const [mode, setMode] = useState('sign-in');
  const [mailOpen, setMailOpen] = useState(false);
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(redirectError && redirectError !== 'link' ? redirectError : '');
  const [linkEmail, setLinkEmail] = useState(() => pendingLink()?.email || '');
  const [linkPassword, setLinkPassword] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [overrideName, setOverrideName] = useState('');
  const [namedUid, setNamedUid] = useState('');
  const [myScores, setMyScores] = useState([]);
  const [scoresLoading, setScoresLoading] = useState(false);
  const [scoresError, setScoresError] = useState('');
  const [chooserOpen, setChooserOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [showIntro, setShowIntro] = useState(() => claimIntroThisSession(Boolean(user) && introSeen()));
  // Opened from the "?" button: the player asked for it, so no "don't show again" box.
  const [introFromHelp, setIntroFromHelp] = useState(false);
  const dismissIntro = useCallback((hideForever) => {
    if (hideForever) markIntroSeen();
    setShowIntro(false);
    setIntroFromHelp(false);
  }, []);

  // Start reading today's daily document and loading today's two articles now, in the
  // background, so the daily game opens without waiting. Nothing is shown and no clock starts.
  // It runs again when the tab comes back, in case the page sat open for a long time.
  useEffect(() => {
    const warm = () => {
      prefetchDailyDoc();
      prefetchDailyStart({ readDoc: readDailyDoc, resolveStart: resolveStartTitle }).catch(() => {});
    };
    warm();
    const onVisible = () => {
      if (document.visibilityState === 'visible') warm();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  useEffect(() => {
    if (redirectError === 'link') setLinkEmail(pendingLink()?.email || '');
    else if (redirectError) setError(redirectError);
  }, [redirectError]);

  useEffect(() => {
    const localDaily = dailyScores(loadLocalScores());
    if (!user) {
      setMyScores(localDaily);
      setScoresError('');
      setScoresLoading(false);
      return undefined;
    }

    let cancelled = false;
    setScoresLoading(true);
    setScoresError('');
    loadPersonalScores(user.uid)
      .then((rows) => {
        if (cancelled) return;
        noteKnownGames(rows.length);
        setMyScores(dailyScores([...rows, ...localDaily]));
      })
      .catch((loadError) => {
        console.error(loadError);
        if (!cancelled) setScoresError('לא הצלחנו לטעון את התוצאות שלך.');
      })
      .finally(() => {
        if (!cancelled) setScoresLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [user]);

  function switchMode(next) {
    setMode(next);
    setError('');
    setNotice('');
  }

  function openMail() {
    setMailOpen(true);
    switchMode('sign-in');
  }

  function closeMail() {
    setMailOpen(false);
    switchMode('sign-in');
  }

  function startGame() {
    enterFullscreen();
    onStart();
  }

  function startFreePlay(freeKind, pair) {
    enterFullscreen();
    setChooserOpen(false);
    onFreePlay(freeKind, pair);
  }

  async function submitSignIn(event) {
    event.preventDefault();
    const nextEmail = email.trim();
    if (!nextEmail) {
      setError('יש להזין אימייל.');
      return;
    }
    if (!validEmail(nextEmail)) {
      setError('כתובת האימייל אינה תקינה.');
      return;
    }
    if (!password) {
      setError('יש להזין סיסמה.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await signInWithEmailAndPassword(auth, nextEmail, password);
    } catch (signInError) {
      console.error(signInError);
      setError(authErrorMessage(signInError));
    } finally {
      setBusy(false);
    }
  }

  async function submitSignUp(event) {
    event.preventDefault();
    const name = cleanNickname(displayName);
    const nextEmail = email.trim();
    const nameProblem = nicknameProblem(name);
    if (nameProblem) {
      setError(nameProblem);
      return;
    }
    if (!nextEmail) {
      setError('יש להזין אימייל.');
      return;
    }
    if (!validEmail(nextEmail)) {
      setError('כתובת האימייל אינה תקינה.');
      return;
    }
    if (password.length < 6) {
      setError(password ? 'הסיסמה קצרה מדי. נדרשים לפחות 6 תווים.' : 'יש להזין סיסמה.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (!(await nicknameAvailable(name))) {
        setError(NICKNAME_TAKEN);
        return;
      }
      savePendingNickname(name);
      const credential = await createUserWithEmailAndPassword(auth, nextEmail, password);
      await updateProfile(credential.user, { displayName: cleanNickname(name) });
      try {
        await sendEmailVerification(credential.user);
      } catch (sendError) {
        console.error(sendError);
      }
      setNamedUid(credential.user.uid);
      setOverrideName(name);
    } catch (signUpError) {
      console.error(signUpError);
      setError(authErrorMessage(signUpError));
    } finally {
      setBusy(false);
    }
  }

  async function submitReset(event) {
    event.preventDefault();
    const nextEmail = email.trim();
    if (!nextEmail) {
      setError('יש להזין אימייל.');
      return;
    }
    if (!validEmail(nextEmail)) {
      setError('כתובת האימייל אינה תקינה.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await sendPasswordResetEmail(auth, nextEmail);
      setNotice('נשלח קישור לאיפוס הסיסמה.');
    } catch (resetError) {
      console.error(resetError);
      setError(authErrorMessage(resetError, 'לא הצלחנו לשלוח קישור לאיפוס. נסו שוב.'));
    } finally {
      setBusy(false);
    }
  }

  async function continueWithGoogle() {
    setBusy(true);
    setError('');
    setNotice('');
    const provider = new GoogleAuthProvider();
    const popupFallback = new Set([
      'auth/popup-blocked',
      'auth/operation-not-supported-in-this-environment',
    ]);
    try {
      await signInWithPopup(auth, provider);
    } catch (popupError) {
      if (popupError?.code === 'auth/popup-closed-by-user' || popupError?.code === 'auth/cancelled-popup-request') {
        return;
      }
      const link = rememberLinkFromError(popupError);
      if (link) {
        setLinkEmail(link.email);
        setLinkPassword('');
        return;
      }
      if (!popupFallback.has(popupError?.code)) {
        console.error(popupError);
        setError(authErrorMessage(popupError));
        return;
      }
      try {
        await signInWithRedirect(auth, provider);
      } catch (redirectError) {
        console.error(redirectError);
        setError(authErrorMessage(redirectError));
      }
    } finally {
      setBusy(false);
    }
  }

  // The email already has a password account: sign in with it once, then attach Google to the same uid.
  async function submitLink(event) {
    event.preventDefault();
    const link = pendingLink();
    if (!link) {
      setLinkEmail('');
      return;
    }
    if (!linkPassword) {
      setError('יש להזין סיסמה.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const credential = await signInWithEmailAndPassword(auth, link.email, linkPassword);
      await linkWithCredential(credential.user, link.credential);
      await credential.user.reload();
      clearPendingLink();
      setLinkEmail('');
      setLinkPassword('');
      setNotice('חשבון Google חובר. מעכשיו אפשר להתחבר בשתי הדרכים.');
    } catch (linkError) {
      console.error(linkError);
      setError(authErrorMessage(linkError, 'החיבור נכשל. נסו שוב.'));
    } finally {
      setBusy(false);
    }
  }

  function cancelLink() {
    clearPendingLink();
    setLinkEmail('');
    setLinkPassword('');
    setError('');
  }

  async function connectGoogle() {
    if (!user) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await linkWithPopup(user, new GoogleAuthProvider());
      await user.reload();
      setNotice('חשבון Google חובר. מעכשיו אפשר להתחבר בשתי הדרכים.');
    } catch (linkError) {
      if (linkError?.code !== 'auth/popup-closed-by-user' && linkError?.code !== 'auth/cancelled-popup-request') {
        console.error(linkError);
        setError(authErrorMessage(linkError, 'החיבור נכשל. נסו שוב.'));
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleSignOut() {
    setError('');
    try {
      await signOut(auth);
    } catch (signOutError) {
      console.error(signOutError);
      setError('ההתנתקות נכשלה. נסו שוב.');
    }
  }

  const greeting = publicName(
    user?.displayName?.trim() || (user?.uid === namedUid ? overrideName : ''),
    '',
  ) || accountName(user);

  const logoSrc = theme === 'dark' ? '/wikiwiki-logo-dark.webp' : '/wikiwiki-logo.webp';

  return (
    <Stage
      className="stage-home"
      corner={(
        <>
          <ShareAppButton />
          <HelpButton
            onClick={() => {
              setIntroFromHelp(true);
              setShowIntro(true);
            }}
          />
        </>
      )}
    >
      <button className="how-to-play" type="button" onClick={onTutorial}>
        איך משחקים?
      </button>
      <main className="home-page">
        <header className="home-hero">
          <h1 className="home-title">
            <img
              className="home-logo rise"
              src={logoSrc}
              alt="WikiWiki"
              width={800}
              height={654}
              fetchPriority="high"
              decoding="async"
            />
          </h1>
        </header>
        <section className="home-actions" aria-label="התחלה">
          {user ? <h2 className="greeting">שלום, {greeting}</h2> : null}
          <button className="primary" type="button" onClick={startGame}>משחק יומי</button>
          <button className="secondary" type="button" onClick={() => setChooserOpen(true)}>משחק חופשי</button>
          <button className="text-button home-board-link home-results-button" type="button" onClick={onLeaderboard}>
            תוצאות
            <svg className="home-results-chevron" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
              <path fill="currentColor" d="M6.22 2.72a.75.75 0 0 1 1.06 0l5 5a.75.75 0 0 1 0 1.06l-5 5a.75.75 0 1 1-1.06-1.06L10.69 8 6.22 3.78a.75.75 0 0 1 0-1.06Z" />
            </svg>
          </button>
          {onDesk ? (
            <button className="text-button home-board-link" type="button" onClick={onDesk}>
              ניהול המשחק
            </button>
          ) : null}
          <div className="home-more">
            {user ? (
              <>
                {error ? <p className="form-error" role="alert">{error}</p> : null}
                <section className="my-scores" aria-label="התוצאה היומית שלי">
                  <h3>התוצאה היומית שלי</h3>
                  {scoresLoading ? <p className="status">טוען תוצאות…</p> : null}
                  {scoresError ? <p className="form-error" role="alert">{scoresError}</p> : null}
                  {!scoresLoading && !scoresError && myScores.length === 0 ? (
                    <p className="empty">עדיין אין תוצאות.</p>
                  ) : null}
                  {myScores.length > 0 ? (
                    <div className="score-list">
                      {myScores.map((row) => (
                        <div className="my-score" key={row.id}>
                          <span>{formatScoreDate(row.timestamp)}</span>
                          <span><bdi dir="ltr">{row.pagesVisited}</bdi> צעדים</span>
                          <bdi className="clock" dir="ltr">{formatDuration(row.timeTaken)}</bdi>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </section>
                {notice ? <p className="form-note" role="status">{notice}</p> : null}
                {!providerIds(user).includes('google.com') ? (
                  <button className="text-button" type="button" onClick={connectGoogle} disabled={busy}>
                    חיבור חשבון Google
                  </button>
                ) : null}
                <button className="text-button danger" type="button" onClick={handleSignOut}>
                  התנתקות
                </button>
                {!onDesk ? (
                  <button className="text-button danger delete-account" type="button" onClick={() => setDeleteOpen(true)}>
                    מחיקת החשבון
                  </button>
                ) : null}
              </>
            ) : (
              <>
                {myScores.length > 0 ? (
                  <section className="my-scores" aria-label="התוצאה היומית שלי">
                    <h3>התוצאה היומית שלי</h3>
                    <div className="score-list">
                      {myScores.map((row) => (
                        <div className="my-score" key={row.id}>
                          <span>{formatScoreDate(row.timestamp)}</span>
                          <span><bdi dir="ltr">{row.pagesVisited}</bdi> צעדים</span>
                          <bdi className="clock" dir="ltr">{formatDuration(row.timeTaken)}</bdi>
                        </div>
                      ))}
                    </div>
                  </section>
                ) : null}
                {linkEmail ? (
                  <div className="mail-form">
                    <h2>חיבור חשבון Google</h2>
                    <p className="form-note">
                      כבר יש חשבון עם <bdi dir="ltr">{linkEmail}</bdi>. הזינו את הסיסמה שלו פעם אחת,
                      ונחבר אליו את Google. הכינוי והתוצאות יישארו.
                    </p>
                    <form onSubmit={submitLink} noValidate>
                      <label htmlFor="link-password">סיסמה</label>
                      <input
                        id="link-password"
                        type="password"
                        dir="ltr"
                        value={linkPassword}
                        onChange={(event) => setLinkPassword(event.target.value)}
                        autoComplete="current-password"
                        disabled={busy}
                        autoFocus
                      />
                      {error ? <p className="form-error" role="alert">{error}</p> : null}
                      <button className="primary" type="submit" disabled={busy}>
                        {busy ? 'מחבר…' : 'חיבור והתחברות'}
                      </button>
                    </form>
                    <div className="form-links">
                      <button className="text-button" type="button" onClick={() => { cancelLink(); setEmail(linkEmail); setMailOpen(true); switchMode('reset'); }}>
                        שכחתי סיסמה
                      </button>
                      <button className="text-button" type="button" onClick={cancelLink}>
                        ביטול
                      </button>
                    </div>
                  </div>
                ) : mailOpen ? (
                  mode === 'reset' ? (
                    <div className="mail-form">
                      <h2>איפוס סיסמה</h2>
                      <form onSubmit={submitReset} noValidate>
                        <label htmlFor="reset-email">אימייל</label>
                        <input
                          id="reset-email"
                          type="email"
                          dir="ltr"
                          value={email}
                          onChange={(event) => setEmail(event.target.value)}
                          autoComplete="username"
                          autoCapitalize="none"
                          spellCheck={false}
                          disabled={busy}
                        />
                        {error ? <p className="form-error" role="alert">{error}</p> : null}
                        {notice ? <p className="form-note">{notice}</p> : null}
                        <button className="primary" type="submit" disabled={busy}>
                          {busy ? 'שולח…' : 'שליחת קישור לאיפוס'}
                        </button>
                      </form>
                      <div className="form-links">
                        <button className="text-button" type="button" onClick={() => switchMode('sign-in')}>
                          חזרה להתחברות
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="mail-form">
                      <div className={mode === 'sign-up' ? 'segment is-sign-up' : 'segment'} role="tablist" aria-label="סוג כניסה">
                        <span className="segment-thumb" aria-hidden="true" />
                        <button
                          id="tab-sign-in"
                          type="button"
                          role="tab"
                          aria-selected={mode === 'sign-in'}
                          aria-controls="account-panel"
                          onClick={() => switchMode('sign-in')}
                        >
                          התחברות
                        </button>
                        <button
                          id="tab-sign-up"
                          type="button"
                          role="tab"
                          aria-selected={mode === 'sign-up'}
                          aria-controls="account-panel"
                          onClick={() => switchMode('sign-up')}
                        >
                          חשבון חדש
                        </button>
                      </div>
                      <form
                        id="account-panel"
                        role="tabpanel"
                        aria-labelledby={mode === 'sign-up' ? 'tab-sign-up' : 'tab-sign-in'}
                        onSubmit={mode === 'sign-up' ? submitSignUp : submitSignIn}
                        noValidate
                      >
                        {mode === 'sign-up' ? (
                          <>
                            <label htmlFor="display-name">כינוי</label>
                            <NicknameField id="display-name" value={displayName} onChange={setDisplayName} disabled={busy} />
                          </>
                        ) : null}
                        <label htmlFor="account-email">אימייל</label>
                        <input
                          id="account-email"
                          type="email"
                          dir="ltr"
                          value={email}
                          onChange={(event) => setEmail(event.target.value)}
                          autoComplete="username"
                          autoCapitalize="none"
                          spellCheck={false}
                          disabled={busy}
                        />
                        <label htmlFor="account-password">סיסמה</label>
                        <input
                          id="account-password"
                          type="password"
                          dir="ltr"
                          value={password}
                          onChange={(event) => setPassword(event.target.value)}
                          autoComplete={mode === 'sign-up' ? 'new-password' : 'current-password'}
                          disabled={busy}
                        />
                        {error ? <p className="form-error" role="alert">{error}</p> : null}
                        <button className="primary" type="submit" disabled={busy}>
                          {busy ? 'רגע…' : (mode === 'sign-up' ? 'יצירת חשבון' : 'התחברות')}
                        </button>
                      </form>
                      <div className="form-links">
                        {mode === 'sign-in' ? (
                          <button className="text-button" type="button" onClick={() => switchMode('reset')}>
                            שכחתי סיסמה
                          </button>
                        ) : (
                          <button className="text-button" type="button" onClick={() => switchMode('sign-in')}>
                            כבר יש לי חשבון
                          </button>
                        )}
                        <button className="text-button" type="button" onClick={closeMail}>
                          חזרה
                        </button>
                      </div>
                    </div>
                  )
                ) : (
                  <div className="account-actions">
                    <button className="secondary google auth-choice" type="button" onClick={continueWithGoogle} disabled={busy}>
                      <span className="google-mark" aria-hidden="true">G</span>
                      התחברות או הרשמה עם Google
                    </button>
                    <button className="secondary auth-choice" type="button" onClick={openMail} disabled={busy}>
                      התחברות או הרשמה עם אימייל
                    </button>
                    {error ? <p className="form-error" role="alert">{error}</p> : null}
                  </div>
                )}
              </>
            )}
          </div>
        </section>
        <footer className="home-footer">
          <ConsentNote onOpenPage={onOpenPage} />
          <InfoLinks onOpen={onOpenPage} className="footer-links" report />
          <p className="wiki-attribution">תוכן מוויקיפדיה העברית, ברישיון CC BY-SA 4.0</p>
        </footer>
      </main>
      {deleteOpen && user ? (
        <Suspense fallback={null}>
          <DeleteAccountDialog user={user} onClose={() => setDeleteOpen(false)} />
        </Suspense>
      ) : null}
      <IntroAlert open={showIntro && !chooserOpen} rememberable={Boolean(user) && !introFromHelp} onDismiss={dismissIntro} />
      {chooserOpen ? <FreePlayChooser onPlay={startFreePlay} onClose={() => setChooserOpen(false)} /> : null}
    </Stage>
  );
}
