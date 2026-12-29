// Test-only hooks. They work only when the native host was started with HB_TEST_MODE=1 (the test
// harness sets this in the throwaway browser's environment), so an agent cannot use them to skip
// safety rules.

import { answerQuestion, lastQuestionId, pendingQuestions } from '../approvals';
import { bridge } from '../bridge';
import { stalledCommands } from '../cdp';
import { accept, decline } from '../notice';
import { testHooks } from '../screenshots';
import { sessions } from '../sessions';
import { getSettings, saveSettings } from '../settings';
import { allHolds, releaseHold, simulateReload as simulateHoldReload } from '../signin';
import { text, ToolError } from '../util';
import type { ToolFn } from './common';

declare const __HB_TEST__: boolean;

/** Every switch of tab or window focus since the last reset, so a test sees even a short one. */
let switches: Array<{ tabId?: number; windowId: number }> = [];
if (__HB_TEST__) {
  chrome.tabs.onActivated.addListener(e => switches.push({ tabId: e.tabId, windowId: e.windowId }));
  chrome.windows.onFocusChanged.addListener(windowId => switches.push({ windowId }));
}

export const debugTool: ToolFn = async (ctx, args) => {
  if (!bridge.host?.testMode)
    throw new ToolError('Unknown tool "_debug".');
  switch (args.op) {
    case 'late-group-event':
      sessions.lateGroupEvent = true;
      return text('ok');
    case 'leave-before-script':
      testHooks.leaveTo = String(args.url);
      return text('ok');
    case 'lose-navigate-reply':
      testHooks.loseNavigateReply = true;
      return text('ok');
    case 'stall-command':
      stalledCommands.add(String(args.method));
      return text('ok');
    case 'stall-capture':
      testHooks.stallCapture = true;
      return text('ok');
    case 'notice':
      await (args.accept ? accept() : decline());
      return text('ok');
    case 'sweep-idle':
      await sessions.sweepIdle();
      return text('swept');
    // The minute a cut-off session still counts as at work has passed.
    case 'grace-over':
      sessions.all().forEach(s => s.liveUntil = 0);
      return text('ok');
    case 'simulate-reload':
      await simulateHoldReload();
      await sessions.simulateReload();
      return text('restored');
    case 'simulate-restart': {
      // What a browser restart leaves: the same groups and pages under new ids, and no memory.
      await sessions.forgetMemory();
      // A real restart fires no tab events; the ones made here must not rewrite what was stored.
      const stored = await chrome.storage.local.get(['sessions-backup', 'leftover-groups']);
      for (const group of await chrome.tabGroups.query({})) {
        const old = await chrome.tabs.query({ groupId: group.id });
        const ids: number[] = [];
        for (const tab of old)
          ids.push((await chrome.tabs.create({ url: tab.url, windowId: group.windowId, active: false })).id!);
        const groupId = await chrome.tabs.group({ tabIds: ids as [number, ...number[]], createProperties: { windowId: group.windowId } });
        await chrome.tabGroups.update(groupId, { title: group.title, color: group.color });
        await chrome.tabs.remove(old.map(t => t.id!));
      }
      await new Promise(r => setTimeout(r, 800));
      await chrome.storage.local.set(stored);
      await chrome.storage.session.remove(['sessions', 'hb-stop-latch']);
      await sessions.restore();
      return text('restarted');
    }
    case 'groups': {
      const groups = await chrome.tabGroups.query({});
      const out = await Promise.all(groups.map(async g => ({ id: g.id, title: g.title, color: g.color, windowId: g.windowId, tabs: (await chrome.tabs.query({ groupId: g.id })).map(t => t.id) })));
      return text(JSON.stringify(out), out);
    }
    case 'tabs': {
      const tabs = await chrome.tabs.query({});
      const out = tabs.map(t => ({ id: t.id, url: t.url, groupId: t.groupId, windowId: t.windowId, active: t.active, owner: t.id !== undefined ? sessions.ownerOf(t.id)?.title : undefined }));
      const windows = (await chrome.windows.getAll()).map(w => ({ id: w.id, type: w.type, width: w.width, height: w.height }));
      return text(JSON.stringify({ tabs: out, windows }), { tabs: out, windows });
    }
    case 'focus': {
      const windows = await chrome.windows.getAll({ populate: true });
      const out = {
        switches,
        windows: windows.map(w => ({ id: w.id, type: w.type, focused: w.focused, active: w.tabs?.find(t => t.active)?.id })),
      };
      if (args.reset)
        switches = [];
      return text(JSON.stringify(out), out);
    }
    case 'owner-window': {
      const win = await chrome.windows.create({ url: args.url ?? 'about:blank', focused: true });
      return text('ok', { windowId: win!.id, tabId: win!.tabs![0].id });
    }
    case 'minimize':
      await chrome.windows.update(Number(args.windowId), { state: 'minimized' });
      return text('ok');
    case 'close-window':
      await chrome.windows.remove(Number(args.windowId));
      return text('ok');
    case 'activate':
      await chrome.tabs.update(Number(args.tabId), { active: true });
      return text('ok');
    case 'stop':
      await sessions.stopSession(ctx.session, 'the owner pressed Stop');
      return text('stopped');
    // A failure the agent cannot act around, as another extension's frame causes.
    case 'fail':
      ctx.session.error = { at: Date.now(), detail: 'test' };
      sessions.changed();
      return text('failed');
    case 'stop-all':
      await sessions.stopAll('the owner pressed Stop all');
      return text('stopped all');
    case 'resume-all':
      sessions.resumeAll();
      return text('resumed all');
    case 'resume':
      sessions.resumeSession(ctx.session);
      return text('resumed');
    case 'settings':
      await saveSettings(args.settings ?? {});
      return text('ok');
    case 'settings-get': {
      const settings = await getSettings();
      return text(JSON.stringify(settings), settings);
    }
    case 'block-rules': {
      const rules = await chrome.declarativeNetRequest.getSessionRules();
      return text(JSON.stringify(rules), { rules });
    }
    case 'answer': {
      const id = lastQuestionId();
      if (!id)
        throw new ToolError('No question pending');
      answerQuestion(id, String(args.answer));
      return text('answered');
    }
    case 'release-holds': {
      for (const h of allHolds())
        await releaseHold(h.id, args.answer === 'continue' ? 'continue' : 'skip');
      return text('released');
    }
    case 'holds':
      return text(JSON.stringify(allHolds()), allHolds());
    case 'questions': {
      const questions = pendingQuestions();
      return text(JSON.stringify(questions), questions);
    }
    case 'open-user-tab': {
      const tab = await chrome.tabs.create({ url: args.url ?? 'about:blank', active: !!args.active, openerTabId: args.openerTabId });
      return text(String(tab.id), { tabId: tab.id });
    }
    // The owner taking a tab somewhere, past every agent check.
    case 'owner-navigate':
      await chrome.tabs.update(Number(args.tabId), { url: String(args.url) });
      return text('ok');
    case 'group-tab':
      await chrome.tabs.group({ tabIds: [Number(args.tabId)], groupId: Number(args.groupId) });
      return text('grouped');
    case 'ungroup-tab':
      await chrome.tabs.ungroup(Number(args.tabId));
      return text('ungrouped');
    case 'capture-visible': {
      // Unlike the agent's screenshots, this includes the indicator overlay. For visual checks.
      const tab = await chrome.tabs.get(Number(args.tabId));
      await chrome.tabs.update(tab.id!, { active: true });
      await new Promise(r => setTimeout(r, Number(args.delay ?? 400)));
      const data = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      return { content: [{ type: 'image', data: data.split(',')[1], mimeType: 'image/png' }] };
    }
    default:
      throw new ToolError(`unknown op ${args.op}`);
  }
};
