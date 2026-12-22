// One display of a delivery: its steps, its actions, and the reports and timers that
// belong to that display (Message Format clauses 9, 12, 14.6 and 15.2).

import { isPageHidden } from '../utils/page-hidden.js';
import { MAX_TIMER_MS } from '../utils/timeout.js';
import { uuid } from '../utils/uuid.js';
import {
  anchorOf,
  holds,
  htmlAction,
  questionsIn,
  type Action,
  type Delivery,
  type Question,
} from './delivery.js';
import type { InAppDependencies } from './dependencies.js';
import { outcomeOf, problemOf, within, type Answer, type Entry } from './questions.js';
import { mayOpen } from './links.js';
import { drawMessage } from './renderer.js';
import type { NewReport, Report } from './reports.js';

/** A message counts as displayed after a continuous second on a visible page (15.2). */
const DISPLAYED_AFTER_MS = 1_000;
/** The `track` actions custom HTML may ask for in one display (correction 20). */
const MAX_HTML_TRACKS = 10;
/** How long a tour's step waits for its element, and how often it looks (correction 17). */
export const ELEMENT_WAIT_MS = 5_000;
const ELEMENT_POLL_MS = 250;
/** After a change of step, activations are ignored this long (clause 14.8). */
const STEP_SETTLE_MS = 300;

/** What a display needs from its session. */
type DisplayHooks = {
  deps: InAppDependencies;
  /**
   * Makes a report for this delivery (and tells the site's listeners). `own`: a click
   * that saves a choice to the contact.
   */
  report(report: NewReport, own?: boolean): void;
  /** Stores the reports just made at once: the page is about to go. */
  storeReports(): void;
  /**
   * The display is gone; `closed` when the delivery closed for good. `snoozedFor`: it
   * waits this long, in ms, before Kirora is asked again.
   */
  gone(closed: boolean, snoozedFor?: number): void;
  /** Asks Kirora for the message that `componentId`'s showMessage action shows. */
  followOn(componentId: string): void;
  /** Where it was left on another page, to go on from (correction 17). */
  resume?: Resume;
  /** Whether step `stepId` may show on this page. */
  fits(stepId: string): boolean;
  /** Keeps where it is, or that it ended for the visit. */
  keep(resume: Resume): void;
  /** How long until the delivery expires, in ms. */
  expiresIn: number;
  /** Already reported displayed this session: a banner or inline message (15.2). */
  displayedBefore: boolean;
  /** `displayed` was reported. */
  noteDisplayed(): void;
};

/** Where a message was left, to go on from (see `Session.resumes`). */
export type Resume =
  | {
      path: string[];
      displayId: string;
      locked: number;
      completed: boolean;
      entries: Record<string, Entry>;
      ended?: never;
    }
  | { ended: true; path?: never };

export class Display {
  private readonly displayId: string;
  /** The steps the customer has taken, ending with the current one (clause 9.3). */
  private readonly path: string[];
  /** What the customer entered, by question: kept to draw a control again (10.1). */
  private readonly entries: Map<string, Entry>;
  /** The customer has entered something: the message no longer closes by itself. */
  entered = false;
  /**
   * The placement or element it's drawn in or beside, for the current step. A page that
   * swaps it for another with the same id draws it again there.
   */
  anchor: HTMLElement | null | undefined;
  /** Waiting for a tour step's element (correction 17). */
  private elementTimer: ReturnType<typeof setInterval> | undefined;
  /** Waiting for a tour step's element: its old one may go meanwhile. */
  get waiting(): boolean {
    return this.elementTimer !== undefined;
  }
  /** Steps at the start of the path the customer can't go back to, after submit (9.4). */
  private locked: number;
  private completed: boolean;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly drawn: ReturnType<typeof drawMessage>;
  /** Reported displayed, or counted as reported (clause 15.2). */
  displayed: boolean;
  /** At least half of it is in view (clause 15.2). */
  private inView = false;
  /** The video events reported, so each is reported once a display. */
  private readonly videoSaid = new Set<string>();
  /** On screen: drawn, and its html documents loaded, if it has any (clause 17.4). */
  private revealed = false;
  private displayedTimer: ReturnType<typeof setTimeout> | undefined;
  /** Activations before this (`performance.now()`) are ignored (clause 14.8). */
  private settledAt = 0;
  private isGone = false;
  /** `track` actions custom HTML asked for in this display. */
  private htmlTracks = 0;

  /** autoDismiss time left (ms), and since when it has been counting down. */
  private autoLeft: number | undefined;
  private autoSince: number | undefined;
  private autoTimer: ReturnType<typeof setTimeout> | undefined;
  /** The pointer or focus is inside the message: autoDismiss waits (clause 5.2). */
  private holding = false;

  constructor(
    readonly delivery: Delivery,
    private readonly hooks: DisplayHooks,
  ) {
    // Where it was left on another page, the same display going on (correction 17).
    const { resume } = hooks;
    const left = resume && !resume.ended ? resume : undefined;
    this.path = left ? [...left.path] : [delivery.steps[0]!.id];
    this.displayId = left?.displayId ?? uuid();
    this.locked = left?.locked ?? 0;
    this.completed = left?.completed ?? false;
    this.entries = new Map(Object.entries(left?.entries ?? {}));
    this.displayed = hooks.displayedBefore || Boolean(left);
    this.autoLeft = delivery.display.autoDismiss;
    this.anchor = anchorOf(delivery, this.stepId);
    this.drawn = drawMessage(
      delivery,
      {
        activate: (componentId, actions) => this.activate(componentId, actions),
        entry: (questionId) => this.entries.get(questionId),
        entered: (questionId, entry) => {
          this.entries.set(questionId, entry);
          this.entered = true;
          this.countDown();
        },
        // Kept with the answers, but looking at another tab isn't entering anything.
        keep: (key, entry) => this.entries.set(key, entry),
        ready: () => this.ready,
        close: (outside) => {
          // A tap outside doesn't lose what the customer entered (clause 14.6).
          if (outside && this.entered) {
            return;
          }
          this.dismiss();
        },
        // An image or player may answer after the message went, even after a sign-out.
        imageFailed: () =>
          this.isGone || this.report('failed', { reason: 'imageFailed' }),
        countdownEnded: () => this.dismiss('autoDismiss'),
        // A choice that submits (submitOnChoose): seen first, however soon it's chosen.
        submit: () => {
          if (this.ready) {
            this.sendDisplayed();
            this.run([{ type: 'submit' }], { dismiss: false });
          }
        },
        htmlAction: (componentId, raw, tapped) =>
          this.htmlAction(componentId, raw, tapped),
        // Never shown, so not counted, and never tried again (clause 17.4).
        htmlFailed: () => {
          if (this.isGone) {
            return;
          }
          this.report('failed', { reason: 'htmlFailed' });
          this.remove(true);
        },
        inView: (inView) => {
          this.inView = inView;
          this.revealed = true;
          this.onVisibility();
        },
        video: (componentId, event) => {
          // Once a display, even when its step is drawn again.
          const said = `${event} ${componentId}`;
          if (this.isGone || this.videoSaid.has(said)) {
            return;
          }
          this.videoSaid.add(said);
          if (event === 'failed') {
            this.report('failed', { reason: 'videoFailed' });
          } else {
            this.report(event === 'started' ? 'videoStarted' : 'videoCompleted', {
              stepId: this.stepId,
              componentId,
            });
          }
        },
        hold: (inside) => {
          this.holding = inside;
          this.countDown();
        },
      },
      this.stepId,
    );
    this.report('stepViewed', { stepId: this.stepId });
    document.addEventListener('visibilitychange', this.onVisibility);
    this.onVisibility();
    this.expireAt(Date.now() + hooks.expiresIn);
  }

  /**
   * An expired message closes, unless the customer has entered something (14.6). A timer
   * can't wait past about 25 days, so a later expiry is waited for in turns.
   */
  private expireAt(at: number): void {
    const left = at - Date.now();
    this.expiryTimer = setTimeout(
      () => (left > MAX_TIMER_MS ? this.expireAt(at) : this.entered || this.remove(true)),
      Math.min(left, MAX_TIMER_MS),
    );
  }

  /** On screen, and its step up long enough to take a tap (clause 14.8). */
  private get ready(): boolean {
    return !this.isGone && performance.now() >= this.settledAt;
  }

  /** Step `stepId`'s questions now: on tabs, only the panel showing's (correction 20). */
  private questionsOf(stepId: string | undefined): Question[] {
    const step = this.delivery.steps.find(({ id }) => id === stepId);
    return step ? questionsIn(step.root, (key) => this.entries.get(key)) : [];
  }

  get stepId(): string {
    return this.path[this.path.length - 1]!;
  }

  /**
   * Takes the message off screen. `closed`: for good, or back to waiting (14.6).
   * `snoozedFor`: not for good, but its answers go, and it waits this long (ms).
   */
  remove(closed: boolean, snoozedFor?: number): void {
    if (this.isGone) {
      return;
    }
    this.isGone = true;
    if (closed || snoozedFor) {
      this.sendAnswered();
    }
    clearTimeout(this.displayedTimer);
    clearTimeout(this.autoTimer);
    clearTimeout(this.expiryTimer);
    clearInterval(this.elementTimer);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.drawn.remove();
    this.hooks.gone(closed, snoozedFor);
  }

  private report(type: Report['type'], more: Partial<Report> = {}, own = false): void {
    const { messageId, revision } = this.delivery;
    this.hooks.report(
      { messageId, displayId: this.displayId, revision, type, ...more },
      own,
    );
  }

  /** At most once a display; closing or activating sooner still counts (15.2). */
  private sendDisplayed(): void {
    clearTimeout(this.displayedTimer);
    if (!this.displayed) {
      this.displayed = true;
      this.report('displayed');
      this.hooks.noteDisplayed();
    }
  }

  /** A continuous second while visible for `displayed`; autoDismiss counts only then. */
  private readonly onVisibility = () => {
    // Only going out of sight restarts the second: a check that finds it still
    // visible leaves the wait running.
    if (this.displayed || isPageHidden() || !this.inView) {
      clearTimeout(this.displayedTimer);
      this.displayedTimer = undefined;
    } else {
      this.displayedTimer ??= setTimeout(() => this.sendDisplayed(), DISPLAYED_AFTER_MS);
    }
    this.countDown();
  };

  /**
   * Runs autoDismiss's countdown once the message is on screen, while the page is visible
   * and nothing holds it.
   */
  private countDown(): void {
    clearTimeout(this.autoTimer);
    if (this.autoLeft === undefined || this.isGone || this.entered || !this.revealed) {
      return;
    }
    const now = performance.now();
    if (this.autoSince !== undefined) {
      this.autoLeft -= now - this.autoSince;
      this.autoSince = undefined;
    }
    if (isPageHidden() || this.holding) {
      return;
    }
    this.autoSince = now;
    this.autoTimer = setTimeout(
      () => this.dismiss('autoDismiss'),
      Math.max(this.autoLeft, 0),
    );
  }

  /** The customer closed it, or it closed by itself: it counts as displayed (15.2). */
  private dismiss(reason?: 'autoDismiss'): void {
    // Clicked again while it fades away.
    if (this.isGone) {
      return;
    }
    this.sendDisplayed();
    this.report('dismissed', { reason });
    this.remove(true);
  }

  /**
   * Runs `actions` in order, stopping at one that fails or is blocked (clause 9.1). A
   * click is reported only for the customer's own action (clause 17.4).
   */
  private activate(componentId: string, actions: Action[], byCustomer = true): void {
    if (!this.ready) {
      return;
    }
    const onlyDismiss = actions.length === 1 && actions[0]!.type === 'dismiss';
    if (onlyDismiss || byCustomer) {
      this.sendDisplayed();
      if (onlyDismiss) {
        this.report('dismissed');
      } else {
        this.report(
          'clicked',
          { stepId: this.stepId, componentId },
          actions.some(({ type }) => type === 'setAttribute'),
        );
      }
    }
    this.run(actions, { dismiss: false, componentId });
  }

  /**
   * Runs `actions` in turn. A push prompt holds the rest until it closes (clause 9.7);
   * they then run if the message is still open.
   */
  private run(
    actions: Action[],
    after: {
      url?: string;
      dismiss: boolean;
      /** A submit ran, so the response completes once nothing more is asked. */
      submitted?: boolean;
      /** What was activated, for a showMessage action. */
      componentId?: string;
      /** It closes to show the message that this component's action asks for. */
      followOn?: string;
      /** It closes until Kirora shows it again, after this long (ms). */
      snooze?: number;
    },
  ): void {
    const { deps } = this.hooks;
    const { messageId, dispatchId } = this.delivery;
    for (const [index, action] of actions.entries()) {
      if (action.type === 'requestPushPermission') {
        void deps.requestPush(action.marketingConsent).then(() => {
          if (!this.isGone) {
            this.run(actions.slice(index + 1), after);
          }
        });
        return;
      }
      if (action.type === 'openUrl') {
        // Only https and the site's schemes (clause 17.3). The site's handler hears an
        // allowed link in its turn, so its router can move before a later dismiss.
        if (!mayOpen(action.url, deps.linkSchemes)) {
          deps.log('error', `In-app link not opened: ${action.url}`);
          break;
        }
        if (!deps.openLink(action.url)) {
          after.url = action.url;
        }
      } else if (action.type === 'track') {
        deps.track(action.name, action.properties);
      } else if (action.type === 'copyText') {
        // Without the clipboard (an insecure page, an old browser) the rest still run.
        navigator.clipboard?.writeText(action.text).catch(() => undefined);
      } else if (action.type === 'performAction') {
        const { action: name, value } = action;
        if (!deps.runAction({ action: name, value, messageId, dispatchId })) {
          break;
        }
      } else if (action.type === 'goToStep') {
        if (!this.stepAnswered()) {
          break;
        }
        const to = this.target(action);
        if (after.submitted) {
          this.complete(to);
        }
        this.goTo(to);
      } else if (action.type === 'submit') {
        if (!this.stepAnswered()) {
          break;
        }
        after.submitted = true;
        // A later step change or dismiss in the same list says where it goes; without
        // one, the step's `next`, or the following one; after the last, the end.
        if (
          !actions
            .slice(index + 1)
            .some(({ type }) => type === 'goToStep' || type === 'dismiss')
        ) {
          const { steps } = this.delivery;
          const at = steps.findIndex(({ id }) => id === this.stepId);
          const to = steps[at]!.next ?? steps[at + 1]?.id;
          if (to === undefined) {
            after.dismiss = true;
          } else {
            this.complete(to);
            this.goTo(to);
          }
        }
      } else if (action.type === 'back') {
        if (this.path.length - 2 >= this.locked) {
          this.sendAnswered();
          this.path.pop();
          this.stepChanged(true);
        }
      } else if (action.type === 'dismiss') {
        after.dismiss = true;
      } else if (action.type === 'snooze') {
        after.snooze = action.ms;
      } else if (action.type === 'showMessage') {
        after.followOn = after.componentId;
      } else if (action.type === 'complete') {
        this.complete(undefined, true);
      }
      // setAttribute: Kirora saves it when the click is reported (clause 9.9).
      // requestReview: a browser has no store to ask; the click is still reported.
    }
    if (after.snooze) {
      // Its click tells Kirora; this counts it apart from a close.
      this.report('dismissed', { reason: 'snoozed' });
      this.remove(false, after.snooze);
    } else if (after.dismiss || after.followOn) {
      if (after.submitted) {
        this.complete(undefined);
      }
      this.remove(true);
      if (after.followOn) {
        this.hooks.followOn(after.followOn);
      }
    }
    // A link the site didn't open opens in this tab once the other actions have run.
    if (after.url) {
      // The page goes: its reports are stored first, as the lock may come too late.
      this.hooks.storeReports();
      location.assign(after.url);
    }
  }

  /**
   * An action an html document asked for (clause 17.4): checked like one from the
   * delivery. A link opens, and a click is reported, only for the customer's own action.
   */
  private htmlAction(componentId: string, raw: unknown, tapped: boolean): void {
    const action = htmlAction(raw, this.delivery);
    if (!action || (action.type === 'openUrl' && !tapped)) {
      return;
    }
    // A document's script may ask for events without a tap: at most 10 a display
    // (correction 20).
    if (action.type === 'track' && ++this.htmlTracks > MAX_HTML_TRACKS) {
      return;
    }
    this.activate(componentId, [action], tapped);
  }

  /**
   * After a submit, on the way to step `to` (undefined: the end): the response completes,
   * with every step's answers, once nothing more is asked. Before that, each step's own
   * answers go as it's left. `now`: a complete action, which completes it wherever it is.
   */
  private complete(to: string | undefined, now = false): void {
    if (!this.completed && (now || !this.questionsOf(to).length)) {
      this.completed = true;
      this.locked = this.path.length;
      this.report('completed', { answers: this.answers() });
    }
  }

  /** Where `action` goes: its first branch whose condition holds, or its own step. */
  private target(action: Extract<Action, { type: 'goToStep' }>): string {
    const answers = this.answers();
    return (
      action.branches?.find(({ when }) => holds(when, answers))?.stepId ?? action.stepId
    );
  }

  /** Goes to `stepId`: back along the path if it's on it, otherwise on (clause 9.3). */
  private goTo(stepId: string): void {
    const index = this.path.indexOf(stepId);
    // Not to the current step, or to one before a submit (clause 9.4).
    if (index === this.path.length - 1 || (index >= 0 && index < this.locked)) {
      return;
    }
    this.sendAnswered();
    if (index >= 0) {
      this.path.length = index + 1;
    } else {
      this.path.push(stepId);
    }
    this.stepChanged(index >= 0);
  }

  /** The answers that count, from the steps on the path (clause 10.1). */
  private answers(stepIds = this.path): Record<string, Answer> {
    // Without a prototype: a question's id may be a name every object has.
    const answers = Object.create(null) as Record<string, Answer>;
    for (const stepId of stepIds) {
      for (const question of this.questionsOf(stepId)) {
        const outcome = this.outcome(question);
        if ('answer' in outcome) {
          answers[question.questionId] = outcome.answer;
          // An "Other" option's words, under their own id, while it's chosen.
          const chosen = [outcome.answer].flat();
          const other =
            question.type === 'choicePicker'
              ? question.options.find(({ value, text }) => text && chosen.includes(value))
                  ?.text
              : undefined;
          const words = other && this.entries.get(other.questionId);
          if (other && typeof words === 'string' && words.trim()) {
            answers[other.questionId] = within(words.trim(), other.maxLength);
          }
        }
      }
    }
    return answers;
  }

  private outcome(question: Question) {
    return outcomeOf(
      question,
      this.entries.get(question.questionId),
      this.delivery.language,
    );
  }

  /** The current step's answers, as the customer leaves it or it closes (15.2). */
  private sendAnswered(): void {
    // A step the response was completed on: its answers went with it.
    if (this.completed && this.path.length <= this.locked) {
      return;
    }
    const answers = this.answers([this.stepId]);
    if (Object.keys(answers).length > 0) {
      this.report('answered', { stepId: this.stepId, answers });
    }
  }

  /**
   * Whether the current step can be left by goToStep or submit: if not, the controls in
   * the way show why (clause 10.2).
   */
  private stepAnswered(): boolean {
    const problems = this.questionsOf(this.stepId).flatMap((question) => {
      const message = problemOf(question, this.outcome(question));
      return message ? [{ questionId: question.questionId, message }] : [];
    });
    if (problems.length > 0) {
      this.drawn.showProblems(problems);
    }
    return problems.length === 0;
  }

  private stepChanged(back: boolean): void {
    const { stepId, delivery, hooks } = this;
    // A message with steps on their own pages keeps where it is, for the visit.
    if (delivery.steps.some(({ pageRules }) => pageRules)) {
      const { path, displayId, locked, completed } = this;
      // With what was entered, for branches and going back.
      const entries = Object.fromEntries(this.entries);
      hooks.keep({ path: [...path], displayId, locked, completed, entries });
    }
    // On another page: it goes back to waiting, to go on from here on one of the step's.
    if (!hooks.fits(stepId)) {
      this.remove(false);
      return;
    }
    // A tour's step waits up to 5 seconds for its element, taps ignored meanwhile; one that
    // doesn't come ends the message for the visit (correction 17).
    clearInterval(this.elementTimer);
    this.settledAt = Infinity;
    const started = Date.now();
    const show = () => {
      const element = anchorOf(delivery, stepId);
      if (element === null) {
        if (Date.now() - started >= ELEMENT_WAIT_MS) {
          this.report('failed', { reason: 'elementMissing', stepId });
          hooks.keep({ ended: true });
          this.remove(false);
        }
        return false;
      }
      clearInterval(this.elementTimer);
      this.elementTimer = undefined;
      this.anchor = element;
      this.drawn.showStep(stepId, back);
      this.settledAt = performance.now() + STEP_SETTLE_MS;
      this.report('stepViewed', { stepId });
      return true;
    };
    if (!show()) {
      this.elementTimer = setInterval(show, ELEMENT_POLL_MS);
    }
  }
}
