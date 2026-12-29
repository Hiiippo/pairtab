// The first-run notice, as in the design (hbrowser-panel-v2). Plain data: the panel, the settings
// copy of the notice and the background's version check all use it.

export const NOTICE_VERSION = 4; // raise when the meaning changes, so people are asked again

export const NOTICE = {
  title: 'Before agents can work in this browser',
  terms: [
    ['They act as you', 'Agents work in your own Chrome and can use any account you’re signed in to.'],
    ['What they see goes to your model provider', 'The text and screenshots of pages an agent reads are sent to the model provider your Hermes profile uses, and kept in Hermes’ history.'],
    ['Opening the panel shares the tab', 'The tab you open this panel on is shared with the chat agent, which can read it and act on it as you. Close the panel, or take the tab out of its group, to end that.'],
    ['Pages can mislead them', 'A web page can contain instructions that try to turn an agent away from what you asked.'],
    ['They make mistakes', 'Some are hard to undo, such as a sent message or a deleted file.'],
    ['The checks have gaps', 'PairTab asks before sensitive actions and refuses to type passwords and card numbers. It won’t catch every case.'],
    ['Commands follow your Hermes settings', 'Whether an agent asks before running a command on your computer is set in Hermes, and some settings run commands without asking. PairTab never changes that. Its own checks in this browser apply in every setting.'],
    ['No sites are blocked yet', 'Keep agents away from banking, health and other sensitive sites, or block those sites in settings.'],
    ['You can always stop', 'Press Stop on the page or in this panel at any time.'],
  ] as Array<[string, string]>,
  duty: 'If you accept, you’re responsible for what agents do in this browser.',
  later: 'Agents can’t act in this browser until you read and accept the notice.',
};
