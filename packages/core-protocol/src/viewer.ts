import { z } from 'zod';

export const VIEWER_PROTOCOL_VERSION = 1;
export const VIEWER_MAX_FRAME_CHARS = 400_000;
export const VIEWER_MAX_INPUT_EVENTS = 64;

export const ViewerAccessSchema = z.enum(['off', 'agent', 'all']);
export type ViewerAccess = z.infer<typeof ViewerAccessSchema>;

export const ViewerMouseButtonSchema = z.enum(['none', 'left', 'middle', 'right']);
export type ViewerMouseButton = z.infer<typeof ViewerMouseButtonSchema>;

export const ViewerInputEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('mouse'),
    type: z.enum(['mouseMoved', 'mousePressed', 'mouseReleased', 'mouseWheel']),
    x: z.number().finite().min(-10_000).max(50_000),
    y: z.number().finite().min(-10_000).max(50_000),
    button: ViewerMouseButtonSchema.optional(),
    buttons: z.int().min(0).max(63).optional(),
    clickCount: z.int().min(0).max(3).optional(),
    modifiers: z.int().min(0).max(15).optional(),
    deltaX: z.number().finite().min(-10_000).max(10_000).optional(),
    deltaY: z.number().finite().min(-10_000).max(10_000).optional(),
  }),
  z.strictObject({
    kind: z.literal('key'),
    type: z.enum(['keyDown', 'rawKeyDown', 'keyUp']),
    key: z.string().max(64),
    code: z.string().max(64).optional(),
    text: z.string().max(128).optional(),
    windowsVirtualKeyCode: z.int().min(0).max(255).optional(),
    modifiers: z.int().min(0).max(15).optional(),
    autoRepeat: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('text'),
    text: z.string().min(1).max(4096),
  }),
]);
export type ViewerInputEvent = z.infer<typeof ViewerInputEventSchema>;

const browserName = z.string().min(1).max(32);
const profileName = z.string().trim().min(1).max(40);
const tabIdSchema = z.int().nonnegative();

export const ViewerClientMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('viewer:hello'), v: z.literal(VIEWER_PROTOCOL_VERSION) }),
  z.strictObject({
    type: z.literal('viewer:watch'),
    browser: browserName,
    profile: profileName.optional(),
    tabId: tabIdSchema,
    maxWidth: z.int().min(200).max(1920),
    maxHeight: z.int().min(200).max(1920).optional(),
    viewWidth: z.int().min(280).max(2560).optional(),
    viewHeight: z.int().min(200).max(2560).optional(),
    zoom: z.number().finite().min(0.4).max(2).optional(),
    autoZoom: z.boolean().optional(),
    fitViewport: z.boolean().optional(),
    dpr: z.number().finite().min(1).max(2).optional(),
    wsPort: z.int().min(1024).max(65535).optional(),
    wsToken: z.string().regex(/^[0-9a-f]{32,128}$/).optional(),
    quality: z.int().min(20).max(90),
    fps: z.int().min(1).max(60).optional(),
  }),
  z.strictObject({ type: z.literal('viewer:unwatch') }),
  z.strictObject({
    type: z.literal('viewer:ack'),
    browser: browserName.optional(),
    profile: profileName.optional(),
    tabId: tabIdSchema.optional(),
    seq: z.int().nonnegative(),
  }),
  z.strictObject({
    type: z.literal('viewer:input'),
    browser: browserName,
    profile: profileName.optional(),
    tabId: tabIdSchema,
    events: z.array(ViewerInputEventSchema).min(1).max(VIEWER_MAX_INPUT_EVENTS),
  }),
  z.strictObject({
    type: z.literal('viewer:nav'),
    browser: browserName,
    profile: profileName.optional(),
    tabId: tabIdSchema,
    op: z.enum(['back', 'forward', 'reload', 'stop', 'goto']),
    url: z.string().max(4096).optional(),
  }),
  z.strictObject({
    type: z.literal('viewer:tab'),
    browser: browserName,
    profile: profileName.optional(),
    op: z.enum(['new', 'close', 'front']),
    tabId: tabIdSchema.optional(),
    url: z.string().max(4096).optional(),
  }),
  z.strictObject({
    type: z.literal('viewer:control'),
    browser: browserName,
    profile: profileName.optional(),
    tabId: tabIdSchema,
    take: z.boolean(),
    force: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('viewer:dialog'),
    browser: browserName,
    profile: profileName.optional(),
    tabId: tabIdSchema,
    accept: z.boolean(),
    promptText: z.string().max(1000).optional(),
  }),
  z.strictObject({ type: z.literal('viewer:panic') }),
]);
export type ViewerClientMessage = z.infer<typeof ViewerClientMessageSchema>;

export const ViewerTabSchema = z.object({
  id: tabIdSchema,
  windowId: z.int(),
  title: z.string().max(512),
  url: z.string().max(4096),
  active: z.boolean(),
  agent: z.boolean(),
  space: z.string().max(128).optional(),
  busy: z.boolean(),
  viewable: z.boolean(),
  reason: z.string().max(64).optional(),
});
export type ViewerTab = z.infer<typeof ViewerTabSchema>;

export const ViewerDialogSchema = z.object({
  type: z.string().max(32),
  message: z.string().max(2000),
  defaultPrompt: z.string().max(1000).optional(),
});
export type ViewerDialog = z.infer<typeof ViewerDialogSchema>;

export const ExtensionViewerPayloadSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('status'),
    access: ViewerAccessSchema,
    level: z.string().max(32),
  }),
  z.object({
    kind: z.literal('tabs'),
    tabs: z.array(ViewerTabSchema).max(500),
    access: ViewerAccessSchema.optional(),
    level: z.string().max(32).optional(),
  }),
  z.object({
    kind: z.literal('frame'),
    tabId: tabIdSchema,
    seq: z.int().nonnegative(),
    data: z.string().max(VIEWER_MAX_FRAME_CHARS),
    w: z.int().positive().max(4096),
    h: z.int().positive().max(4096),
    vw: z.number().positive().max(10_000),
    vh: z.number().positive().max(10_000),
    ts: z.number().finite(),
  }),
  z.object({
    kind: z.literal('meta'),
    tabId: tabIdSchema,
    url: z.string().max(4096),
    title: z.string().max(512),
    loading: z.boolean(),
    canBack: z.boolean().optional(),
    canForward: z.boolean().optional(),
    dialog: ViewerDialogSchema.nullable().optional(),
    blocked: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('activity'),
    tabId: tabIdSchema,
    action: z.string().max(64),
    state: z.enum(['start', 'step', 'end']),
    point: z.object({
      x: z.number().finite(),
      y: z.number().finite(),
      click: z.boolean().optional(),
    }).optional(),
  }),
  z.object({
    kind: z.literal('control'),
    tabId: tabIdSchema,
    owner: z.enum(['none', 'viewer', 'agent']),
  }),
  z.object({
    kind: z.literal('error'),
    code: z.string().max(64),
    tabId: tabIdSchema.optional(),
  }),
]);
export type ExtensionViewerPayload = z.infer<typeof ExtensionViewerPayloadSchema>;
