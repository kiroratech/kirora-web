# @kirora/web

## 0.2.0

Upgrading from 0.1.0: in-app messages are on by default. Once a user signs in, the SDK
loads its in-app code (about 43 kB compressed) and connects to Kirora, even if your
workspace doesn't use in-app messages yet; it then stops until the tab closes. Set
`inApp: false` to keep 0.1.0's behaviour. With the script tag, serve
`kirora-in-app.min.js` beside `kirora.min.js` if you host it yourself.

- In-app messages: the SDK shows the modal messages Kirora sends to the signed-in user,
  if your workspace has in-app messages turned on, and reports when each is displayed,
  clicked or closed. Set `inApp: false` to turn them off on your site. Messages can have
  several steps, close by themselves after a set time, and close when Kirora recalls
  them. They can ask questions with choices, star ratings, scales, dropdowns, text
  fields and checkboxes, and Kirora keeps the answers. They can also play videos, ask
  for push permission (with `push` set up), and save a choice to the contact.
- Messages show as a modal, a fullscreen message or a banner, inside an element marked
  `data-kirora-placement`, or as a tooltip beside one marked `data-kirora-element`. They
  can wait for a delay, a scroll, the pointer leaving the page, or an event you track.
- A modal can set its width and the colour and opacity of the cover behind it.
- A countdown block counts down to a time, ticking each second, then hides or closes the
  message.
- A progress bar shows a value out of a total, such as points towards a reward, and can
  change colour once it's full. Tabs switch between panels, such as monthly and yearly
  prices; only the questions on the panel showing are asked. A row can scroll sideways,
  for a row of cards. A choice option can show a detail at its end, such as a price.
- A link or an app action can carry the option a customer chose, such as the plan to
  check out: links gain it as a query parameter, and `handleInAppAction` gets it as
  `value`. What a customer types is never passed on. A question can be shared by tabs,
  such as monthly and yearly plans, and a thank-you step can close by itself.
- An image can be drawn in one colour, such as an icon in the accent colour. An inbox
  message's icon can have its own colour and background.
- Text can be crossed out, and set in a semibold weight.
- Thin dividers and progress tracks use the theme's divider colour. A pressed filled
  button darkens in dark mode too, rather than lightening.
- A message is reported displayed after a second in view, even when the page checks
  whether it's in view several times in that second.
- Captions use the theme's muted colour, or the text colour at 65% if it has none, and
  text uses the design's line heights.
- A button or block set to fit its content keeps its own width inside a column, rather
  than stretching across it. A message's border keeps its width and style when it frames
  the whole message.
- A button beside text in a row keeps its label on one line, and the text beside it
  wraps instead, down to its longest word. Past that, the label ends in "…". A
  component's corners can be rounded up to 999, to draw a circle or a pill.
- Messages can set more of their look: text spacing, line height, uppercase and
  underline; button padding; borders, shadows and opacity on boxes, images and buttons;
  image and divider alignment. New list and spacer blocks.
- Visitors who haven't signed in can see in-app messages with `inApp: { visitors: true }`,
  once they've said yes with `setTrackingConsent(true)`. Kirora gives the browser a
  visitor token, kept on the site; when the visitor signs in, what they saw comes with
  them. Their plan must include website visitors.
- A push primer message shows only where the browser hasn't asked for push permission
  yet. A message's `extras` reach your `addInAppListener` listeners. A choice question
  can shuffle its options.
- Text sets its own size and weight; buttons their background, text and border colours,
  font, size and weight; questions their text colour and font. Any colour can be a
  theme colour or an exact `#RRGGBB`.
- With `allowCustomHtml: true`, messages written in HTML are shown in a sandboxed frame,
  in browsers that can report a tap inside it (not Safari before 16.4 or Firefox before
  120).
- Messages have a soft shadow and respond to the pointer, a tap and the keyboard:
  buttons and options change colour under the pointer, focus from the keyboard shows a
  ring, list options show a radio or tick mark, stars fill as you point at them, and
  tooltips point at their element. A tooltip shows on the side
  it names when it fits there, and otherwise on the side with the most room, so it never
  covers its element.
- `handleDeepLink`, `handleInAppAction` and `linkSchemes` decide how a message's links
  and actions run; `addInAppListener()` hears what happens to messages; `pauseInApp()`
  and `resumeInApp()` stop new messages appearing for a while.
- Inbox: messages sent to the inbox stay there until the customer reads or deletes
  them. The SDK shows a bell with the unread count, inside the element marked
  `data-kirora-inbox` or in a corner, that opens a panel with the messages. Set
  `inboxButton: false` to use your own button with `openInbox()`, or build your own
  list with `addInboxListener()`, `getInboxMessages()`, `markInboxMessageRead()`,
  `markAllInboxMessagesRead()`, `deleteInboxMessage()` and `openInboxMessage()`.
- Messages and the inbox follow Kirora's new design: fields and options with clearer
  borders, a focus ring in the text colour, a close button that's easier to tap, and
  smoother motion that turns into a short fade when the device asks for less motion. Long
  messages keep their buttons in view while the rest scrolls. Banners can be swiped away
  on touch screens.
- The close button of a modal or fullscreen message sits over its top corner, so it no
  longer takes a row of its own. The first words keep clear of it, and it
  has a backing that shows it on a picture.
- A 0 to 10 scale stays on one row on a phone, with its cells joined where there's no
  room to space them out. On a very narrow screen it splits into even rows.
- Buttons side by side stack when a label doesn't fit on one line, with the main button
  on top. A link button's words line up with the text above and below it.
- When a customer submits a survey and the message closes, it counts as completed, not
  as dismissed.
- Dropdown questions open their own list under the field, with the chosen option ticked
  and a search box when there are more than 10 options. They work with the keyboard and
  screen readers, like the browser's own.
- Buttons can copy a code or other text. A choice question can send the answers as soon
  as one is chosen, a scale can show words under its ends, a text field can ask for a
  minimum length, and a question can show its label above it. A checkbox's words can
  hold links, such as to a privacy policy. A phone question can have a country list
  beside the number, and its answer then includes the country's code.
- A message of several steps can show the customer where they are, as dots or as
  "Step 2 of 3". A step can say which step its Submit button leads to; after the last
  step, Submit closes the message.
- Your workspace can hide the unread count on Kirora's inbox button.
- The inbox loads the newest 100 messages, and older ones as the customer scrolls to the
  end of the list. A site with its own list hears `hasMore` and calls
  `fetchNextInboxPage()`. The unread count still covers the whole inbox.
- `logout()` and withdrawing tracking consent clean up in-app data on the device even
  while in-app messages are off or their code hasn't loaded, such as after a reload.
  With in-app off, only answers still to be sent are kept.
- The inbox's words, such as "Mark all as read", come from Kirora, so new languages and
  your workspace's own words need no SDK update.
- When Kirora can't save a change made in the inbox, such as marking a message read, a
  note says so for a few seconds.
- An element marked `data-kirora-inbox-list` shows the inbox list in a page of your own,
  such as a Notifications page.
- `inboxTheme` restyles Kirora's inbox in code, over your workspace's theme: colours,
  font, text size, corners, panel width, shadow, and light or dark mode for the inbox
  alone. `setInboxTheme()` changes it later.
- In-app messages and the inbox are light by default, whatever the visitor's device. Set
  `colorScheme` to `'dark'`, or to `'system'` to follow the device. `setColorScheme()`
  changes it later, such as from your site's own dark mode switch, including for a message
  already on screen.
- Inbox messages can have a small icon beside the title and a picture under the words.
  `getInboxMessages()` returns `iconUrl` as well as `imageUrl`.
- The inbox shows when each message was sent, has a menu on each message to mark it read
  or unread or delete it, shows grey rows while it loads, explains when it couldn't load
  with a Try again button, and says when it's showing saved messages offline. A deleted
  message goes at once, and comes back if Kirora can't delete it.
- The page behind a modal or full-screen message doesn't scroll while the message is open.
- The inbox panel closes when your `handleDeepLink` opens a message's link.
- With the script tag, `pauseInApp()`, `resumeInApp()`, `setColorScheme()` and
  `setInboxTheme()` take effect as soon as the SDK loads, even while an `identify()` queued
  before them is still under way.
- Without tracking consent, in-app messages are still shown, but nothing about them is
  sent except what the customer entered: answers to a message's questions, and a choice a
  button saves to the contact, as a form submission would be. A message they close stays
  closed on that device, which remembers it without telling Kirora.

- `showMessage(campaignId)`, or a page address with `?kirora_message=<campaignId>`,
  shows a campaign's message now, for a help link or a support agent. Only campaigns
  set to show on demand in Kirora work.
- Message buttons can snooze a message until later, show another message in its place,
  or mark the response complete.
- Messages can leave with their own animation, and boxes can have a gradient.
- Ratings can show faces, and a choice question can have an "Other" option that asks
  for the customer's own words.
- Page rules can use regular expressions and list the domains a message shows on.
- Tooltip tours: each step can point at its own element marked `data-kirora-element`,
  with the page dimmed around it. A step whose element doesn't appear within 5 seconds
  ends the tour until the next visit.
- A message's steps can show on pages of their own: the message waits, and goes on
  from that step when one of its pages opens during the visit.
- After `logout()`, the SDK tries again to remove the browser's push registration when
  something other than Kirora refuses the request, such as a Wi-Fi sign-in page.
- A push registration that failed while offline is tried again when the browser comes
  back online, instead of waiting for the next `identify()`.
- `setPushEnabled()` saves the choice at once, so closing the page during a sign-in no
  longer loses it, and the next page finishes turning push off. Of several quick calls,
  the last one wins.
- Calling `requestPushPermission()` or `setPushEnabled(true)` during `logout()` no
  longer registers the user who is signing out.
- `logout()` is saved as soon as it's called, so closing the page before it's done no
  longer loses it: the next page finishes it.
- Events tracked while `identify()` waits for `fetchUserToken` go as the user it signs in,
  not the user who was signed in before.
- `identify()`, `logout()`, `setTrackingConsent()` and `destroy()` called from `beforeSend`
  now act right after the event is tracked. Before, the event could go to a later user, or
  stay on the device after consent was withdrawn.
- With the script tag, `logLevel: 'none'` now also hides errors from calls the page made
  before the SDK loaded.

## 0.1.0

First release: event tracking, sessions, page views, tracking consent and web push.
