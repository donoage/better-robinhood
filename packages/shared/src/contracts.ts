import { z } from 'zod';

export const AssetClassSchema = z.enum(['option', 'equity']);
export type AssetClass = z.infer<typeof AssetClassSchema>;

export const OptionSideSchema = z.enum(['buy', 'sell']);
export type OptionSide = z.infer<typeof OptionSideSchema>;

export const PositionEffectSchema = z.enum(['open', 'close']);
export type PositionEffect = z.infer<typeof PositionEffectSchema>;

export const OptionActionSchema = z.enum(['BTO', 'STC', 'STO', 'BTC']);
export type OptionAction = z.infer<typeof OptionActionSchema>;

export const OptionTypeSchema = z.enum(['call', 'put']);
export type OptionType = z.infer<typeof OptionTypeSchema>;

export const OrderExecutionTypeSchema = z.enum(['limit', 'market', 'smart_chase']);
export type OrderExecutionType = z.infer<typeof OrderExecutionTypeSchema>;

export const EquityOrderTypeSchema = z.enum(['market', 'limit', 'stop', 'stop_limit', 'smart_chase']);
export type EquityOrderType = z.infer<typeof EquityOrderTypeSchema>;

export const EquityMarketHoursSchema = z.enum(['regular_hours', 'extended_hours', 'all_day_hours']);
export type EquityMarketHours = z.infer<typeof EquityMarketHoursSchema>;

export const EquityTimeInForceSchema = z.enum(['gfd', 'gtc']);
export type EquityTimeInForce = z.infer<typeof EquityTimeInForceSchema>;

export const EquityMarketSessionStateSchema = z.enum([
  'PRE_MARKET',
  'REGULAR_OPEN',
  'AFTER_HOURS',
  'OVERNIGHT_24H',
  'CLOSED',
  'EARLY_CLOSE_SOON',
]);
export type EquityMarketSessionState = z.infer<typeof EquityMarketSessionStateSchema>;

export const TriggerConditionSchema = z.enum(['GTE', 'LTE']);
export type TriggerCondition = z.infer<typeof TriggerConditionSchema>;

export const TriggerExitStyleSchema = z.enum(['SMART', 'MKT', 'FLATTEN']);
export type TriggerExitStyle = z.infer<typeof TriggerExitStyleSchema>;

export const TriggerPriceBasisSchema = z.enum(['UNDERLYING', 'OPTION_MARK']);
export type TriggerPriceBasis = z.infer<typeof TriggerPriceBasisSchema>;

export const TriggerRoleSchema = z.enum(['EXIT', 'ENTRY_BUY', 'ENTRY_SELL']);
export type TriggerRole = z.infer<typeof TriggerRoleSchema>;

export const TriggerStatusSchema = z.enum([
  'ARMED',
  'TRIGGERED',
  'EXECUTED',
  'CANCELLED',
  'CANCELLED_OCO',
  'CANCELLED_FLAT',
  'FAILED',
]);
export type TriggerStatus = z.infer<typeof TriggerStatusSchema>;

export const PriceTriggerSchema = z.object({
  id: z.string().min(1),
  ocoGroupId: z.string().nullable(),
  accountNumber: z.string().min(1),
  assetClass: AssetClassSchema.default('option'),
  optionId: z.string().min(1), // For equity triggers: "eq:<SYMBOL>"
  contractLabel: z.string().min(1),
  underlyingSymbol: z.string().min(1),
  positionType: z.enum(['long', 'short']),
  priceBasis: TriggerPriceBasisSchema.default('UNDERLYING'),
  triggerRole: TriggerRoleSchema.default('EXIT'),
  quantity: z.number().positive().nullable().default(null),
  condition: TriggerConditionSchema,
  targetUnderlyingSubCents: z.number().int().positive(),
  trailOffsetSubCents: z.number().int().positive().nullable().default(null),
  trailPercentBps: z.number().int().min(100).max(9000).nullable().default(null),
  trailWatermarkSubCents: z.number().int().positive().nullable().default(null),
  exitPercent: z.number().int().min(1).max(100),
  exitStyle: TriggerExitStyleSchema,
  confirmTicks: z.number().int().min(1).max(3).default(1),
  consecutiveHits: z.number().int().nonnegative().default(0),
  lastObservedUnderlyingSubCents: z.number().int().nonnegative().nullable().default(null),
  status: TriggerStatusSchema,
  firedOrderId: z.string().nullable().default(null),
  firedRefId: z.string().nullable().optional(),
  statusReason: z.string().nullable().default(null),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type PriceTrigger = z.infer<typeof PriceTriggerSchema>;

export const CreatePriceTriggerRequestSchema = z.object({
  accountNumber: z.string().min(1),
  assetClass: AssetClassSchema.default('option'),
  optionId: z.string().min(1).optional(),
  symbol: z.string().min(1).optional(),
  priceBasis: TriggerPriceBasisSchema.default('UNDERLYING'),
  triggerRole: TriggerRoleSchema.default('EXIT'),
  quantity: z.number().positive().nullable().optional(),
  exitPercent: z.number().int().min(1).max(100).default(100),
  exitStyle: TriggerExitStyleSchema.default('SMART'),
  confirmTicks: z.number().int().min(1).max(3).default(1),
  // Single trigger mode
  condition: TriggerConditionSchema.optional(),
  targetUnderlyingSubCents: z.number().int().positive().nullable().optional(),
  // Programmatic trailing stop ($ sub-cents offset OR % in bps, e.g. 1000 = 10%)
  trailOffsetSubCents: z.number().int().positive().nullable().optional(),
  trailPercentBps: z.number().int().min(100).max(9000).nullable().optional(),
  // OCO Bracket mode (creates 1 or 2 linked triggers)
  takeProfitUnderlyingSubCents: z.number().int().positive().nullable().optional(),
  takeProfitCondition: TriggerConditionSchema.optional(),
  stopLossUnderlyingSubCents: z.number().int().positive().nullable().optional(),
  stopLossCondition: TriggerConditionSchema.optional(),
  allowImmediateTrigger: z.boolean().default(false),
});
export type CreatePriceTriggerRequest = z.input<typeof CreatePriceTriggerRequestSchema>;

export const UpdatePriceTriggerRequestSchema = z.object({
  targetUnderlyingSubCents: z.number().int().positive(),
  allowImmediateTrigger: z.boolean().default(false),
});
export type UpdatePriceTriggerRequest = z.input<typeof UpdatePriceTriggerRequestSchema>;

export function actionToSideEffect(action: OptionAction): { side: OptionSide; positionEffect: PositionEffect } {
  switch (action) {
    case 'BTO':
      return { side: 'buy', positionEffect: 'open' };
    case 'STC':
      return { side: 'sell', positionEffect: 'close' };
    case 'STO':
      return { side: 'sell', positionEffect: 'open' };
    case 'BTC':
      return { side: 'buy', positionEffect: 'close' };
  }
}

export function sideEffectToAction(side: OptionSide, positionEffect: PositionEffect): OptionAction {
  if (side === 'buy' && positionEffect === 'open') return 'BTO';
  if (side === 'sell' && positionEffect === 'close') return 'STC';
  if (side === 'sell' && positionEffect === 'open') return 'STO';
  return 'BTC';
}

export const MinTicksSchema = z.object({
  belowTickSubCents: z.number().int().positive(),
  aboveTickSubCents: z.number().int().positive(),
  cutoffPriceSubCents: z.number().int().nonnegative(),
});

export const AccountSchema = z.object({
  accountNumber: z.string().min(1),
  type: z.enum(['cash', 'margin', 'limited_margin', 'unknown']),
  brokerageAccountType: z.string(),
  agenticAllowed: z.boolean(),
  optionLevel: z.string(),
  state: z.string(),
  dayTradeCount: z.number().int().nonnegative().nullable().optional(),
});
export type Account = z.infer<typeof AccountSchema>;

export const PortfolioSummarySchema = z.object({
  accountNumber: z.string().min(1),
  totalValueCents: z.number().int(),
  equityValueCents: z.number().int(),
  optionsValueCents: z.number().int(),
  cashCents: z.number().int(),
  buyingPowerCents: z.number().int(),
  optionsBuyingPowerCents: z.number().int(),
  dayPnlCents: z.number().int(),
  dayPnlPct: z.number(),
  asOfMs: z.number().int(),
});
export type PortfolioSummary = z.infer<typeof PortfolioSummarySchema>;

export const OptionPositionSchema = z.object({
  optionId: z.string().min(1),
  chainId: z.string().min(1),
  accountNumber: z.string().min(1),
  symbol: z.string().min(1),
  strikeSubCents: z.number().int().positive(),
  expirationDate: z.string().min(1), // YYYY-MM-DD
  settleOnOpen: z.boolean().optional(),
  optionType: OptionTypeSchema,
  positionType: z.enum(['long', 'short']),
  quantity: z.number().int().positive(),
  availableQty: z.number().int().nonnegative(),
  workingCloseQty: z.number().int().nonnegative(),
  collateralHeldQty: z.number().int().nonnegative(),
  pendingExerciseQty: z.number().int().nonnegative(),
  averageCostPerShareSubCents: z.number().int().nonnegative(),
  multiplier: z.number().int().positive(),
  minTicks: MinTicksSchema,
  bidSubCents: z.number().int().nonnegative(),
  askSubCents: z.number().int().nonnegative(),
  markSubCents: z.number().int().nonnegative(),
  lastTradeSubCents: z.number().int().nonnegative(),
  priorCloseSubCents: z.number().int().nonnegative(),
  delta: z.number().nullable().optional(),
  gamma: z.number().nullable().optional(),
  theta: z.number().nullable().optional(),
  vega: z.number().nullable().optional(),
  impliedVolatility: z.number().nullable().optional(),
  openInterest: z.number().int().nonnegative().nullable().optional(),
  volume: z.number().int().nonnegative().nullable().optional(),
  unrealizedPnlCents: z.number().int(),
  unrealizedPnlPct: z.number(),
  marketValueCents: z.number().int(),
  quoteAsOfMs: z.number().int(),
  overnightMarkOnly: z.boolean().optional(),
  overnightStaleRth: z.boolean().optional(),
  dte: z.number().int(),
  tradable: z.boolean(),
});
export type OptionPosition = z.infer<typeof OptionPositionSchema>;

export const EquityPositionSchema = z.object({
  accountNumber: z.string().min(1),
  symbol: z.string().min(1),
  instrumentId: z.string().nullable().optional(),
  quantity: z.number(),
  availableQty: z.number().nonnegative().optional(),
  workingCloseQty: z.number().nonnegative().default(0),
  collateralHeldQty: z.number().nonnegative().default(0),
  pendingOptionsEventsQty: z.number().nonnegative().default(0),
  averageCostSubCents: z.number().int().nonnegative(),
  lastPriceSubCents: z.number().int().nonnegative(),
  bidSubCents: z.number().int().nonnegative(),
  askSubCents: z.number().int().nonnegative(),
  dayPnlCents: z.number().int(),
  totalPnlCents: z.number().int(),
  totalPnlPct: z.number(),
  marketValueCents: z.number().int(),
  quoteAsOfMs: z.number().int().optional(),
  tradable: z.boolean(),
});
export type EquityPosition = z.infer<typeof EquityPositionSchema>;

export const OptionContractQuoteSchema = z.object({
  optionId: z.string().min(1),
  chainId: z.string().min(1),
  symbol: z.string().min(1),
  expirationDate: z.string().min(1),
  strikeSubCents: z.number().int().positive(),
  optionType: OptionTypeSchema,
  multiplier: z.number().int().positive(),
  minTicks: MinTicksSchema,
  bidSubCents: z.number().int().nonnegative(),
  askSubCents: z.number().int().nonnegative(),
  markSubCents: z.number().int().nonnegative(),
  lastTradeSubCents: z.number().int().nonnegative(),
  priorCloseSubCents: z.number().int().nonnegative(),
  bidSize: z.number().int().nonnegative().nullable().optional(),
  askSize: z.number().int().nonnegative().nullable().optional(),
  highFillRateBuySubCents: z.number().int().nonnegative().nullable().optional(),
  highFillRateSellSubCents: z.number().int().nonnegative().nullable().optional(),
  settleOnOpen: z.boolean().optional(),
  delta: z.number().nullable().optional(),
  gamma: z.number().nullable().optional(),
  theta: z.number().nullable().optional(),
  vega: z.number().nullable().optional(),
  impliedVolatility: z.number().nullable().optional(),
  openInterest: z.number().int().nonnegative().nullable().optional(),
  volume: z.number().int().nonnegative().nullable().optional(),
  quoteUpdatedAtMs: z.number().int().nullable().optional(),
  overnightMarkOnly: z.boolean().optional(),
  overnightStaleRth: z.boolean().optional(),
  quoteAsOfMs: z.number().int(),
});
export type OptionContractQuote = z.infer<typeof OptionContractQuoteSchema>;

export const StrikeRowSchema = z.object({
  strikeSubCents: z.number().int().positive(),
  call: OptionContractQuoteSchema.nullable(),
  put: OptionContractQuoteSchema.nullable(),
  heldCallQty: z.number().int(), // >0 long, <0 short, 0 flat
  heldPutQty: z.number().int(),
});
export type StrikeRow = z.infer<typeof StrikeRowSchema>;

export const ChainSnapshotSchema = z.object({
  symbol: z.string().min(1),
  chainId: z.string().min(1),
  underlyingPriceSubCents: z.number().int().nonnegative(),
  underlyingChangePct: z.number(),
  underlyingSparkline: z.array(z.number()),
  expirations: z.array(z.string()),
  selectedExpiration: z.string(),
  strikes: z.array(StrikeRowSchema),
  strikeRadius: z.number().int().positive().optional(),
  truncated: z.boolean().optional(),
  asOfMs: z.number().int(),
});
export type ChainSnapshot = z.infer<typeof ChainSnapshotSchema>;

export const WORKING_ORDER_STATES = [
  'queued',
  'unconfirmed',
  'confirmed',
  'partially_filled',
  'pending_cancel',
  'pending_cancelled',
  'pending_canceled',
  'cancelling',
  'canceling',
  'working',
  'open',
  'pending_approval',
  'awaiting_approval',
  'awaiting_broker_approval',
  'accepted',
] as const;

export const WORKING_ORDER_STATE_SET: ReadonlySet<string> = new Set(WORKING_ORDER_STATES);

export const OrderStateSchema = z.enum([
  'PREVIEWED',
  'GUARD_REJECTED',
  'SUBMITTING',
  'RECONCILING',
  'AWAITING_BROKER_APPROVAL',
  'ACCEPTED_WORKING',
  'PARTIALLY_FILLED',
  'CANCEL_REQUESTED',
  'REPLACING',
  'FILLED',
  'CANCELLED',
  'REJECTED',
  'NOT_FOUND_EXPIRED',
  'NEEDS_MANUAL_INTERVENTION',
]);
export type OrderState = z.infer<typeof OrderStateSchema>;

export const TERMINAL_ORDER_STATES: ReadonlySet<OrderState> = new Set([
  'GUARD_REJECTED',
  'FILLED',
  'CANCELLED',
  'REJECTED',
  'NOT_FOUND_EXPIRED',
]);

export const CONTRACT_LOCKING_STATES: ReadonlySet<OrderState> = new Set([
  'SUBMITTING',
  'RECONCILING',
  'CANCEL_REQUESTED',
  'REPLACING',
  'NEEDS_MANUAL_INTERVENTION',
]);

export const BrokerOrderLegSchema = z.object({
  optionId: z.string().min(1),
  symbol: z.string().optional(),
  strikeSubCents: z.number().int().optional(),
  expirationDate: z.string().optional(),
  optionType: OptionTypeSchema.optional(),
  side: OptionSideSchema,
  positionEffect: PositionEffectSchema,
  ratioQuantity: z.number().int().positive().default(1),
});
export type BrokerOrderLeg = z.infer<typeof BrokerOrderLegSchema>;

export const BrokerOrderSchema = z.object({
  brokerOrderId: z.string().min(1),
  refId: z.string().nullable().optional(),
  accountNumber: z.string().min(1),
  chainSymbol: z.string().min(1),
  legs: z.array(BrokerOrderLegSchema).min(1),
  isMultiLeg: z.boolean(),
  quantity: z.number().int().positive(),
  processedQuantity: z.number().int().nonnegative(),
  remainingQuantity: z.number().int().nonnegative(),
  limitPriceSubCents: z.number().int().nonnegative(),
  averageFillPriceSubCents: z.number().int().nonnegative().nullable().optional(),
  direction: z.enum(['debit', 'credit']).optional(),
  orderType: z.string(),
  timeInForce: z.string(),
  state: z.string(),
  isReplaceable: z.boolean().default(false),
  rejectReason: z.string().nullable().optional(),
  placedAgent: z.string().nullable().optional(),
  agentInitiated: z.boolean().optional(),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type BrokerOrder = z.infer<typeof BrokerOrderSchema>;

export const EquityBrokerOrderSchema = z.object({
  brokerOrderId: z.string().min(1),
  refId: z.string().nullable().optional(),
  accountNumber: z.string().min(1),
  symbol: z.string().min(1),
  instrumentId: z.string().nullable().optional(),
  side: OptionSideSchema,
  orderType: z.string(),
  quantity: z.number().nonnegative(),
  processedQuantity: z.number().nonnegative(),
  remainingQuantity: z.number().nonnegative(),
  notionalCents: z.number().int().nonnegative().nullable().optional(),
  limitPriceSubCents: z.number().int().nonnegative().nullable().optional(),
  stopPriceSubCents: z.number().int().nonnegative().nullable().optional(),
  averageFillPriceSubCents: z.number().int().nonnegative().nullable().optional(),
  timeInForce: z.string(),
  marketHours: z.string().default('regular_hours'),
  state: z.string(),
  isReplaceable: z.boolean().default(false),
  rejectReason: z.string().nullable().optional(),
  placedAgent: z.string().nullable().optional(),
  agentInitiated: z.boolean().optional(),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type EquityBrokerOrder = z.infer<typeof EquityBrokerOrderSchema>;

export const LocalOrderRecordSchema = z.object({
  id: z.string().min(1),
  refId: z.string().min(1),
  payloadHash: z.string().min(1),
  brokerOrderId: z.string().nullable(),
  parentOrderId: z.string().nullable(),
  sagaId: z.string().nullable(),
  accountNumber: z.string().min(1),
  assetClass: AssetClassSchema.default('option'),
  symbol: z.string().min(1).optional(),
  optionId: z.string().min(1), // For equities: "eq:<SYMBOL>"
  contractLabel: z.string().min(1),
  action: OptionActionSchema,
  orderType: z.enum(['limit', 'market', 'smart_chase', 'stop', 'stop_limit']).optional(),
  side: OptionSideSchema,
  positionEffect: PositionEffectSchema,
  quantity: z.number().positive(),
  filledQuantity: z.number().nonnegative(),
  limitPriceSubCents: z.number().int().nonnegative(),
  stopPriceSubCents: z.number().int().nonnegative().nullable().optional(),
  notionalCents: z.number().int().nonnegative().nullable().optional(),
  marketHours: z.string().nullable().optional(),
  multiplier: z.number().int().positive(),
  state: OrderStateSchema,
  rejectReason: z.string().nullable(),
  createdAtMs: z.number().int(),
  updatedAtMs: z.number().int(),
});
export type LocalOrderRecord = z.infer<typeof LocalOrderRecordSchema>;

export const EquityOrderIntentSchema = z
  .object({
    accountNumber: z.string().min(1),
    symbol: z.string().min(1).transform((s) => s.trim().toUpperCase()),
    side: OptionSideSchema,
    orderType: EquityOrderTypeSchema.default('limit'),
    quantity: z.number().min(0.000001).optional(),
    notionalCents: z.number().int().positive().optional(),
    limitPriceSubCents: z.number().int().nonnegative().default(0),
    stopPriceSubCents: z.number().int().positive().optional(),
    timeInForce: EquityTimeInForceSchema.default('gfd'),
    marketHours: EquityMarketHoursSchema.default('regular_hours'),
    skipBrokerReview: z.boolean().default(true),
    ackWideSpread: z.boolean().default(false),
    ackCollarOverride: z.boolean().default(false),
    smartMaxSteps: z.number().int().min(1).max(5).optional(),
    smartStepIntervalMs: z.number().int().min(150).max(2_000).optional(),
    smartFallbackToMarket: z.boolean().optional(),
    smartFastPace: z.boolean().optional(),
  })
  .refine((v) => (v.quantity !== undefined) !== (v.notionalCents !== undefined), {
    message: 'Specify exactly one of quantity (shares) or notionalCents (dollar amount)',
  });
export type EquityOrderIntent = z.infer<typeof EquityOrderIntentSchema>;
export type EquityOrderIntentInput = z.input<typeof EquityOrderIntentSchema>;

export const EquityOrderSubmitRequestSchema = z.object({
  refId: z.string().uuid(),
  intent: EquityOrderIntentSchema,
});
export type EquityOrderSubmitRequest = z.infer<typeof EquityOrderSubmitRequestSchema>;

export const EquityOrderWalkRequestSchema = z.object({
  brokerOrderId: z.string().min(1),
  newLimitPriceSubCents: z.number().int().positive(),
  ackWideSpread: z.boolean().default(false),
  ackCollarOverride: z.boolean().default(false),
});
export type EquityOrderWalkRequest = z.infer<typeof EquityOrderWalkRequestSchema>;

export const EquityFlattenRequestSchema = z.object({
  refId: z.string().uuid().optional(),
  accountNumber: z.string().min(1),
  symbol: z.string().min(1).transform((s) => s.trim().toUpperCase()),
  aggressionTicks: z.number().int().min(0).max(10).default(0),
  maxQuantity: z.number().positive().optional(),
  marketHours: EquityMarketHoursSchema.optional(),
});
export type EquityFlattenRequest = z.infer<typeof EquityFlattenRequestSchema>;

export const SingleLegOrderIntentSchema = z.object({
  accountNumber: z.string().min(1),
  optionId: z.string().min(1),
  symbol: z.string().min(1),
  strikeSubCents: z.number().int().positive(),
  expirationDate: z.string().min(1),
  optionType: OptionTypeSchema,
  action: OptionActionSchema,
  orderType: OrderExecutionTypeSchema.optional(),
  quantity: z.number().int().positive(),
  limitPriceSubCents: z.number().int().nonnegative(),
  timeInForce: z.enum(['gfd', 'gtc']).default('gfd'),
  marketHours: z.enum(['regular_hours', 'regular_curb_hours']).default('regular_hours'),
  skipBrokerReview: z.boolean().default(true),
  ack0dte: z.boolean().default(false),
  ackWideSpread: z.boolean().default(false),
  ackCollarOverride: z.boolean().default(false),
  panicFloorSubCents: z.number().int().positive().optional(),
  panicCeilingSubCents: z.number().int().positive().optional(),
  smartMaxSteps: z.number().int().min(1).max(5).optional(),
  smartStepIntervalMs: z.number().int().min(150).max(2_000).optional(),
  smartFallbackToMarket: z.boolean().optional(),
  smartFastPace: z.boolean().optional(),
});
export type SingleLegOrderIntent = z.infer<typeof SingleLegOrderIntentSchema>;

export const OrderSubmitRequestSchema = z.object({
  refId: z.string().uuid(),
  intent: SingleLegOrderIntentSchema,
});
export type OrderSubmitRequest = z.infer<typeof OrderSubmitRequestSchema>;

export const SpreadStrategyTemplateIdSchema = z.enum([
  'custom',
  'bull_call_spread',
  'bear_put_spread',
  'bull_put_spread',
  'bear_call_spread',
  'iron_condor',
  'straddle',
  'strangle',
  'butterfly',
  'calendar',
]);
export type SpreadStrategyTemplateId = z.infer<typeof SpreadStrategyTemplateIdSchema>;

export interface SpreadStrategyTemplateMeta {
  id: SpreadStrategyTemplateId;
  name: string;
  shortName: string;
  category: 'vertical' | 'neutral' | 'volatility' | 'calendar' | 'custom';
  defaultDirection: 'debit' | 'credit' | 'either';
  legCount: number;
  description: string;
}

export const SPREAD_STRATEGY_TEMPLATES: readonly SpreadStrategyTemplateMeta[] = [
  {
    id: 'custom',
    name: 'Custom Spread',
    shortName: 'Custom',
    category: 'custom',
    defaultDirection: 'either',
    legCount: 2,
    description: 'Build any 2–4 leg option combination manually',
  },
  {
    id: 'bull_call_spread',
    name: 'Bull Call Spread',
    shortName: 'Bull Call',
    category: 'vertical',
    defaultDirection: 'debit',
    legCount: 2,
    description: 'Buy lower-strike call, sell higher-strike call (net debit)',
  },
  {
    id: 'bear_put_spread',
    name: 'Bear Put Spread',
    shortName: 'Bear Put',
    category: 'vertical',
    defaultDirection: 'debit',
    legCount: 2,
    description: 'Buy higher-strike put, sell lower-strike put (net debit)',
  },
  {
    id: 'bull_put_spread',
    name: 'Bull Put Spread',
    shortName: 'Bull Put',
    category: 'vertical',
    defaultDirection: 'credit',
    legCount: 2,
    description: 'Sell higher-strike put, buy lower-strike put (net credit)',
  },
  {
    id: 'bear_call_spread',
    name: 'Bear Call Spread',
    shortName: 'Bear Call',
    category: 'vertical',
    defaultDirection: 'credit',
    legCount: 2,
    description: 'Sell lower-strike call, buy higher-strike call (net credit)',
  },
  {
    id: 'iron_condor',
    name: 'Iron Condor',
    shortName: 'Iron Condor',
    category: 'neutral',
    defaultDirection: 'credit',
    legCount: 4,
    description: 'Sell OTM put spread + sell OTM call spread (4 legs, net credit)',
  },
  {
    id: 'straddle',
    name: 'Long Straddle',
    shortName: 'Straddle',
    category: 'volatility',
    defaultDirection: 'debit',
    legCount: 2,
    description: 'Buy ATM call + buy ATM put at the same strike',
  },
  {
    id: 'strangle',
    name: 'Long Strangle',
    shortName: 'Strangle',
    category: 'volatility',
    defaultDirection: 'debit',
    legCount: 2,
    description: 'Buy OTM call + buy OTM put across the spot price',
  },
  {
    id: 'butterfly',
    name: 'Call Butterfly',
    shortName: 'Butterfly',
    category: 'neutral',
    defaultDirection: 'debit',
    legCount: 3,
    description: 'Buy 1 lower call, sell 2 ATM calls, buy 1 upper call',
  },
  {
    id: 'calendar',
    name: 'Calendar Spread',
    shortName: 'Calendar',
    category: 'calendar',
    defaultDirection: 'debit',
    legCount: 2,
    description: 'Sell near-term ATM call, buy further-dated ATM call',
  },
] as const;

export const MultiLegOrderDirectionSchema = z.enum(['debit', 'credit']);
export type MultiLegOrderDirection = z.infer<typeof MultiLegOrderDirectionSchema>;

export const MultiLegOrderLegSchema = z.object({
  optionId: z.string().min(1),
  symbol: z.string().min(1).transform((s) => s.trim().toUpperCase()),
  strikeSubCents: z.number().int().positive(),
  expirationDate: z.string().min(1),
  optionType: OptionTypeSchema,
  action: OptionActionSchema,
  ratioQuantity: z.number().int().min(1).max(10).default(1),
});
export type MultiLegOrderLeg = z.infer<typeof MultiLegOrderLegSchema>;
export type MultiLegOrderLegInput = z.input<typeof MultiLegOrderLegSchema>;

export const MultiLegOrderIntentSchema = z
  .object({
    accountNumber: z.string().min(1),
    symbol: z.string().min(1).transform((s) => s.trim().toUpperCase()),
    strategy: SpreadStrategyTemplateIdSchema.default('custom'),
    direction: MultiLegOrderDirectionSchema,
    legs: z.array(MultiLegOrderLegSchema).min(2).max(4),
    quantity: z.number().int().positive(),
    limitPriceSubCents: z.number().int().positive(),
    timeInForce: z.enum(['gfd', 'gtc']).default('gfd'),
    marketHours: z.enum(['regular_hours', 'regular_curb_hours']).default('regular_hours'),
    ack0dte: z.boolean().default(false),
    ackWideSpread: z.boolean().default(false),
  })
  .superRefine((val, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < val.legs.length; i++) {
      const leg = val.legs[i]!;
      if (seen.has(leg.optionId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['legs', i, 'optionId'],
          message: `Duplicate option contract (${leg.optionId}) across legs`,
        });
      }
      seen.add(leg.optionId);
      if (leg.symbol !== val.symbol) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['legs', i, 'symbol'],
          message: `Leg symbol (${leg.symbol}) must match spread underlying (${val.symbol})`,
        });
      }
    }
  });
export type MultiLegOrderIntent = z.infer<typeof MultiLegOrderIntentSchema>;
export type MultiLegOrderIntentInput = z.input<typeof MultiLegOrderIntentSchema>;

export const MultiLegOrderSubmitRequestSchema = z.object({
  refId: z.string().uuid(),
  intent: MultiLegOrderIntentSchema,
});
export type MultiLegOrderSubmitRequest = z.infer<typeof MultiLegOrderSubmitRequestSchema>;
export type MultiLegOrderSubmitRequestInput = z.input<typeof MultiLegOrderSubmitRequestSchema>;

export const OrderWalkRequestSchema = z.object({
  brokerOrderId: z.string().min(1),
  newLimitPriceSubCents: z.number().int().positive(),
  ackCollarOverride: z.boolean().default(false),
});
export type OrderWalkRequest = z.infer<typeof OrderWalkRequestSchema>;

export const OrderFlattenRequestSchema = z.object({
  accountNumber: z.string().min(1),
  optionId: z.string().min(1),
  aggressionTicks: z.number().int().min(0).max(5).default(0),
  smartProtective: z.boolean().optional(),
  maxQuantity: z.number().int().positive().optional(),
  panicFloorSubCents: z.number().int().positive().optional(),
  panicCeilingSubCents: z.number().int().positive().optional(),
});
export type OrderFlattenRequest = z.infer<typeof OrderFlattenRequestSchema>;

export const RiskPolicySchema = z.object({
  mode: z.enum(['READ_ONLY', 'LIVE']).default('READ_ONLY'),
  capSizingMode: z.enum(['ACCOUNT_PCT', 'FIXED']).default('ACCOUNT_PCT'),
  maxNotionalPctOfNetLiq: z.number().min(1).max(100).default(25),
  maxPctOfOptionsBp: z.number().min(1).max(100).default(50),
  maxPctOfEquityBp: z.number().min(1).max(100).default(50),
  maxNotionalPerOrderCents: z.number().int().positive().nullable().default(null),
  maxContractsPerOrder: z.number().int().positive().nullable().default(null),
  maxSharesPerOrder: z.number().positive().nullable().default(null),
  maxDailyGrossNotionalPctOfNetLiq: z.number().min(10).max(1000).default(150),
  maxDailyGrossNotionalCents: z.number().int().positive().nullable().default(null),
  allowShortOptions: z.boolean().default(true),
  allowMarketOrders: z.boolean().default(true),
  allowEquityExtendedHours: z.boolean().default(true),
  allow24HourMarket: z.boolean().default(true),
  staleQuoteWarningMs: z.number().int().min(1_000).max(30_000).default(5_000),
  frozenQuoteBlockMs: z.number().int().min(5_000).max(120_000).default(15_000),
  spreadWarningBps: z.number().int().min(50).max(5_000).default(500),
  equitySpreadWarningBps: z.number().int().min(5).max(1_000).default(75),
  require0dteAck: z.boolean().default(false),
  armedDefaultTrigger: z.enum(['HOLD_300MS', 'ONE_CLICK']).default('HOLD_300MS'),
  armedAutoDisarmSec: z.number().int().min(60).max(3_600).default(600),
});
export type RiskPolicy = z.infer<typeof RiskPolicySchema>;

export const DEFAULT_RISK_POLICY: RiskPolicy = RiskPolicySchema.parse({});

export interface EffectiveRiskCaps {
  maxOrderNotionalCents: number;
  maxDailyOpenNotionalCents: number;
  maxContractsPerOrder: number | null;
  source: 'ACCOUNT_PCT' | 'FIXED';
  basisNetLiqCents: number;
  basisOptionsBpCents: number;
}

/**
 * Resolves account-size-proportional caps dynamically from the connected portfolio,
 * falling back to safe floors if portfolio has not loaded yet.
 */
export function resolveEffectiveRiskCaps(
  policy: RiskPolicy,
  portfolio: Pick<PortfolioSummary, 'totalValueCents' | 'optionsBuyingPowerCents'> | null,
): EffectiveRiskCaps {
  const netLiq = Math.max(0, portfolio?.totalValueCents ?? 0);
  const optBp = Math.max(0, portfolio?.optionsBuyingPowerCents ?? 0);

  if (policy.capSizingMode === 'FIXED' && policy.maxNotionalPerOrderCents !== null) {
    return {
      maxOrderNotionalCents: policy.maxNotionalPerOrderCents,
      maxDailyOpenNotionalCents:
        policy.maxDailyGrossNotionalCents ?? policy.maxNotionalPerOrderCents * 5,
      maxContractsPerOrder: policy.maxContractsPerOrder,
      source: 'FIXED',
      basisNetLiqCents: netLiq,
      basisOptionsBpCents: optBp,
    };
  }

  // Account-proportional default: min(NetLiq * pct, OptBP * pct) when both are present,
  // never treating a legitimate $0 optionsBuyingPowerCents as missing.
  // Apply the $100 (10_000 cents) floor ONLY to the percentage-derived auto-cap BEFORE
  // clamping with an explicit user maxNotionalPerOrderCents so sub-$100 user caps are honored.
  const hasNetLiq = portfolio?.totalValueCents != null;
  const hasOptBp = portfolio?.optionsBuyingPowerCents != null;
  const byNetLiq = Math.round((netLiq * policy.maxNotionalPctOfNetLiq) / 100);
  const byOptBp = Math.round((optBp * policy.maxPctOfOptionsBp) / 100);
  let dynamicOrderCap: number;
  if (hasNetLiq && hasOptBp) {
    dynamicOrderCap = Math.min(byNetLiq, byOptBp);
  } else if (hasOptBp) {
    dynamicOrderCap = byOptBp;
  } else if (hasNetLiq) {
    dynamicOrderCap = byNetLiq;
  } else {
    dynamicOrderCap = 0;
  }
  dynamicOrderCap = Math.max(10_000, dynamicOrderCap);
  if (policy.maxNotionalPerOrderCents !== null) {
    dynamicOrderCap = Math.min(dynamicOrderCap, policy.maxNotionalPerOrderCents);
  }

  const dynamicDailyCap =
    policy.maxDailyGrossNotionalCents ??
    Math.max(dynamicOrderCap * 3, Math.round((netLiq * policy.maxDailyGrossNotionalPctOfNetLiq) / 100));

  return {
    maxOrderNotionalCents: dynamicOrderCap,
    maxDailyOpenNotionalCents: dynamicDailyCap,
    maxContractsPerOrder: policy.maxContractsPerOrder,
    source: 'ACCOUNT_PCT',
    basisNetLiqCents: netLiq,
    basisOptionsBpCents: optBp,
  };
}

export interface EffectiveEquityRiskCaps {
  maxOrderNotionalCents: number;
  maxDailyOpenNotionalCents: number;
  maxSharesPerOrder: number | null;
  source: 'ACCOUNT_PCT' | 'FIXED';
  basisNetLiqCents: number;
  basisEquityBpCents: number;
}

/**
 * Resolves equity-specific order risk caps scaled off portfolio equity buying power
 * (`buyingPowerCents`) and net liquidation (`totalValueCents`).
 */
export function resolveEffectiveEquityRiskCaps(
  policy: RiskPolicy,
  portfolio: Pick<PortfolioSummary, 'totalValueCents' | 'buyingPowerCents'> | null,
): EffectiveEquityRiskCaps {
  const netLiq = Math.max(0, portfolio?.totalValueCents ?? 0);
  const eqBp = Math.max(0, portfolio?.buyingPowerCents ?? 0);

  if (policy.capSizingMode === 'FIXED' && policy.maxNotionalPerOrderCents !== null) {
    return {
      maxOrderNotionalCents: policy.maxNotionalPerOrderCents,
      maxDailyOpenNotionalCents:
        policy.maxDailyGrossNotionalCents ?? policy.maxNotionalPerOrderCents * 5,
      maxSharesPerOrder: policy.maxSharesPerOrder ?? null,
      source: 'FIXED',
      basisNetLiqCents: netLiq,
      basisEquityBpCents: eqBp,
    };
  }

  const hasNetLiq = portfolio?.totalValueCents != null;
  const hasEqBp = portfolio?.buyingPowerCents != null;
  const byNetLiq = Math.round((netLiq * policy.maxNotionalPctOfNetLiq) / 100);
  const byEqBp = Math.round((eqBp * (policy.maxPctOfEquityBp ?? 50)) / 100);
  let dynamicOrderCap: number;
  if (hasNetLiq && hasEqBp) {
    dynamicOrderCap = Math.min(byNetLiq, byEqBp);
  } else if (hasEqBp) {
    dynamicOrderCap = byEqBp;
  } else if (hasNetLiq) {
    dynamicOrderCap = byNetLiq;
  } else {
    dynamicOrderCap = 0;
  }
  dynamicOrderCap = Math.max(10_000, dynamicOrderCap);
  if (policy.maxNotionalPerOrderCents !== null) {
    dynamicOrderCap = Math.min(dynamicOrderCap, policy.maxNotionalPerOrderCents);
  }

  const dynamicDailyCap =
    policy.maxDailyGrossNotionalCents ??
    Math.max(dynamicOrderCap * 3, Math.round((netLiq * policy.maxDailyGrossNotionalPctOfNetLiq) / 100));

  return {
    maxOrderNotionalCents: dynamicOrderCap,
    maxDailyOpenNotionalCents: dynamicDailyCap,
    maxSharesPerOrder: policy.maxSharesPerOrder ?? null,
    source: 'ACCOUNT_PCT',
    basisNetLiqCents: netLiq,
    basisEquityBpCents: eqBp,
  };
}

export const GUARD_CHECK_CODES = {
  READ_ONLY_MODE: 'READ_ONLY_MODE',
  SCHEMA_MISMATCH: 'SCHEMA_MISMATCH',
  TRANSPORT_NOT_READY: 'TRANSPORT_NOT_READY',
  ACCOUNT_NOT_FOUND: 'ACCOUNT_NOT_FOUND',
  AGENTIC_TRADING_DISABLED: 'AGENTIC_TRADING_DISABLED',
  CONTRACT_LOCKED: 'CONTRACT_LOCKED',
  MARKET_ORDERS_DISABLED: 'MARKET_ORDERS_DISABLED',
  QUOTE_UNAVAILABLE: 'QUOTE_UNAVAILABLE',
  QUOTE_FROZEN: 'QUOTE_FROZEN',
  QUOTE_STALE: 'QUOTE_STALE',
  CROSSED_QUOTE: 'CROSSED_QUOTE',
  STALE_OVERNIGHT_RTH_QUOTE: 'STALE_OVERNIGHT_RTH_QUOTE',
  ZERO_BID_ILLIQUID: 'ZERO_BID_ILLIQUID',
  WIDE_SPREAD_ACK_REQUIRED: 'WIDE_SPREAD_ACK_REQUIRED',
  WIDE_SPREAD_ACKNOWLEDGED: 'WIDE_SPREAD_ACKNOWLEDGED',
  MARKET_SELL_ZERO_BID: 'MARKET_SELL_ZERO_BID',
  MARKET_BUY_ZERO_ASK: 'MARKET_BUY_ZERO_ASK',
  SMART_CHASE_NO_VALID_QUOTE: 'SMART_CHASE_NO_VALID_QUOTE',
  INVALID_TICK_INCREMENT: 'INVALID_TICK_INCREMENT',
  INVALID_PANIC_FLOOR_TICK: 'INVALID_PANIC_FLOOR_TICK',
  INVALID_PANIC_CEILING_TICK: 'INVALID_PANIC_CEILING_TICK',
  COLLAR_OVERRIDE_ACCEPTED: 'COLLAR_OVERRIDE_ACCEPTED',
  COLLAR_BREACH: 'COLLAR_BREACH',
  NO_LONG_POSITION_TO_CLOSE: 'NO_LONG_POSITION_TO_CLOSE',
  EXCEEDS_AVAILABLE_LONG_QTY: 'EXCEEDS_AVAILABLE_LONG_QTY',
  NO_SHORT_POSITION_TO_CLOSE: 'NO_SHORT_POSITION_TO_CLOSE',
  EXCEEDS_AVAILABLE_SHORT_QTY: 'EXCEEDS_AVAILABLE_SHORT_QTY',
  CONFLICTING_OPEN_SIDE_EXISTING_LONG: 'CONFLICTING_OPEN_SIDE_EXISTING_LONG',
  CONFLICTING_OPEN_SIDE_EXISTING_SHORT: 'CONFLICTING_OPEN_SIDE_EXISTING_SHORT',
  SHORT_OPTIONS_DISABLED: 'SHORT_OPTIONS_DISABLED',
  STO_ESTIMATE: 'STO_ESTIMATE',
  PORTFOLIO_UNAVAILABLE: 'PORTFOLIO_UNAVAILABLE',
  INSUFFICIENT_OPTIONS_BUYING_POWER: 'INSUFFICIENT_OPTIONS_BUYING_POWER',
  MAX_ORDER_NOTIONAL_EXCEEDED: 'MAX_ORDER_NOTIONAL_EXCEEDED',
  MAX_CONTRACTS_EXCEEDED: 'MAX_CONTRACTS_EXCEEDED',
  MAX_DAILY_OPEN_NOTIONAL_EXCEEDED: 'MAX_DAILY_OPEN_NOTIONAL_EXCEEDED',
  CLOSING_EXEMPT_FROM_CAPS: 'CLOSING_EXEMPT_FROM_CAPS',
  MARKET_CLOSED: 'MARKET_CLOSED',
  PRE_MARKET_QUEUED: 'PRE_MARKET_QUEUED',
  PRE_MARKET_MARKET_ORDER_BLOCKED: 'PRE_MARKET_MARKET_ORDER_BLOCKED',
  EXTENDED_HOURS_MARKET_ORDER_BLOCKED: 'EXTENDED_HOURS_MARKET_ORDER_BLOCKED',
  EARLY_CLOSE_SOON: 'EARLY_CLOSE_SOON',
  CONTRACT_EXPIRED: 'CONTRACT_EXPIRED',
  ZERO_DTE_ACK_REQUIRED: 'ZERO_DTE_ACK_REQUIRED',
  ZERO_DTE_ACKNOWLEDGED: 'ZERO_DTE_ACKNOWLEDGED',
  // Equity-specific guardrail codes
  EQUITY_TRADING_UNSUPPORTED: 'EQUITY_TRADING_UNSUPPORTED',
  INSUFFICIENT_EQUITY_BUYING_POWER: 'INSUFFICIENT_EQUITY_BUYING_POWER',
  NO_EQUITY_POSITION_TO_SELL: 'NO_EQUITY_POSITION_TO_SELL',
  EXCEEDS_AVAILABLE_SHARES: 'EXCEEDS_AVAILABLE_SHARES',
  SHARES_LOCKED_FOR_COLLATERAL: 'SHARES_LOCKED_FOR_COLLATERAL',
  EXTENDED_HOURS_DISABLED: 'EXTENDED_HOURS_DISABLED',
  OVERNIGHT_24H_DISABLED: 'OVERNIGHT_24H_DISABLED',
  EXTENDED_HOURS_LIMIT_ONLY: 'EXTENDED_HOURS_LIMIT_ONLY',
  FRACTIONAL_EXTENDED_HOURS_BLOCKED: 'FRACTIONAL_EXTENDED_HOURS_BLOCKED',
  FRACTIONAL_NOTIONAL_ORDER_TYPE_UNSUPPORTED: 'FRACTIONAL_NOTIONAL_ORDER_TYPE_UNSUPPORTED',
  STOP_PRICE_REQUIRED: 'STOP_PRICE_REQUIRED',
  STOP_PRICE_INVALID: 'STOP_PRICE_INVALID',
  INVALID_SHARE_QUANTITY: 'INVALID_SHARE_QUANTITY',
  MAX_SHARES_EXCEEDED: 'MAX_SHARES_EXCEEDED',
  EQUITY_MARKET_CLOSED: 'EQUITY_MARKET_CLOSED',
  // Multi-leg option spread guardrail codes
  MULTI_LEG_UNSUPPORTED: 'MULTI_LEG_UNSUPPORTED',
  MULTI_LEG_INVALID_LEGS: 'MULTI_LEG_INVALID_LEGS',
} as const;
export type GuardCheckCode = (typeof GUARD_CHECK_CODES)[keyof typeof GUARD_CHECK_CODES];

export const GuardCheckResultSchema = z.object({
  allowed: z.boolean(),
  code: z.string(),
  severity: z.enum(['INFO', 'WARN', 'BLOCK']),
  message: z.string(),
  requiresAck: z.enum(['0DTE', 'WIDE_SPREAD', 'COLLAR']).optional(),
});
export type GuardCheckResult = z.infer<typeof GuardCheckResultSchema>;

export const GuardEvaluationSchema = z.object({
  allowed: z.boolean(),
  checks: z.array(GuardCheckResultSchema),
  estimatedNotionalCents: z.number().int(),
  estimatedCollateralCents: z.number().int(),
  spreadBps: z.number().int(),
  quoteAgeMs: z.number().int(),
  effectiveMaxOrderNotionalCents: z.number().int(),
});
export type GuardEvaluation = z.infer<typeof GuardEvaluationSchema>;

export const TransportStateSchema = z.enum([
  'DISCONNECTED',
  'AUTH_REQUIRED',
  'CONNECTING',
  'SCHEMA_MISMATCH',
  'READY',
  'DEGRADED',
]);
export type TransportState = z.infer<typeof TransportStateSchema>;

export const MarketSessionStateSchema = z.enum([
  'REGULAR_OPEN',
  'EXTENDED_CURB',
  'CLOSED',
  'EARLY_CLOSE_SOON',
]);
export type MarketSessionState = z.infer<typeof MarketSessionStateSchema>;

export const AuditEventSchema = z.object({
  seq: z.number().int(),
  tsMs: z.number().int(),
  eventType: z.string(),
  correlationId: z.string(),
  refId: z.string().nullable(),
  orderId: z.string().nullable(),
  payload: z.record(z.unknown()),
});
export type AuditEvent = z.infer<typeof AuditEventSchema>;

export const IndexQuotePulseSchema = z.object({
  symbol: z.string().min(1),
  priceSubCents: z.number().int().nonnegative(),
  prevCloseSubCents: z.number().int().nonnegative(),
  changePct: z.number(),
  updatedAtMs: z.number().int().nonnegative().optional(),
});
export type IndexQuotePulse = z.infer<typeof IndexQuotePulseSchema>;

export const UnderlyingQuoteSessionLabelSchema = z.enum(['RTH', 'PM', 'AH', '24H']);
export type UnderlyingQuoteSessionLabel = z.infer<typeof UnderlyingQuoteSessionLabelSchema>;

export const UnderlyingQuoteDetailSchema = z.object({
  priceSubCents: z.number().int().nonnegative(),
  regPriceSubCents: z.number().int().nonnegative().optional(),
  prevCloseSubCents: z.number().int().nonnegative(),
  changePct: z.number(),
  extPriceSubCents: z.number().int().nonnegative().optional(),
  extChangePct: z.number().optional(),
  sessionLabel: UnderlyingQuoteSessionLabelSchema.optional(),
  quoteAsOfMs: z.number().int().nonnegative().optional(),
});
export type UnderlyingQuoteDetail = z.infer<typeof UnderlyingQuoteDetailSchema>;

export const WatchlistSummarySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  symbols: z.array(z.string()),
});
export type WatchlistSummary = z.infer<typeof WatchlistSummarySchema>;

export const EarningsAlertInfoSchema = z.object({
  symbol: z.string().min(1),
  nextReportDate: z.string().nullable(),
  timing: z.string().nullable(),
  epsEstimate: z.number().nullable(),
  daysUntil: z.number().int().nullable(),
});
export type EarningsAlertInfo = z.infer<typeof EarningsAlertInfoSchema>;

export const RealizedPnlSummarySchema = z.object({
  dayCents: z.number().int().nullable(),
  monthCents: z.number().int().nullable(),
  ytdCents: z.number().int().nullable(),
});
export type RealizedPnlSummary = z.infer<typeof RealizedPnlSummarySchema>;

export const EquityPriceBookLevelSchema = z.object({
  priceSubCents: z.number().int().nonnegative(),
  quantity: z.number().int().nonnegative(),
});
export type EquityPriceBookLevel = z.infer<typeof EquityPriceBookLevelSchema>;

export const EquityPriceBookSnapshotSchema = z.object({
  symbol: z.string().min(1),
  bids: z.array(EquityPriceBookLevelSchema),
  asks: z.array(EquityPriceBookLevelSchema),
  asOfMs: z.number().int(),
});
export type EquityPriceBookSnapshot = z.infer<typeof EquityPriceBookSnapshotSchema>;

export const ServerWatchdogGapSchema = z.object({
  detectedAtMs: z.number().int(),
  gapSec: z.number().int().positive(),
  armedCount: z.number().int().positive(),
});
export type ServerWatchdogGap = z.infer<typeof ServerWatchdogGapSchema>;

export const ExecutionScorecardSchema = z.object({
  sampleCount: z.number().int().nonnegative(),
  smartFillCount: z.number().int().nonnegative(),
  step1FillRatePct: z.number().nullable(),
  avgChaseSteps: z.number().nullable(),
  avgSlippageVsMidSubCents: z.number().int().nullable(),
  p50AckMs: z.number().int().nullable(),
  p95AckMs: z.number().int().nullable(),
});
export type ExecutionScorecard = z.infer<typeof ExecutionScorecardSchema>;

export const CockpitSnapshotSchema = z.object({
  snapshotSeq: z.number().int(),
  serverNowMs: z.number().int(),
  lastPollSuccessMs: z.number().int(),
  lastQuotePollSuccessMs: z.number().int().optional(),
  isSimServer: z.boolean(),
  transportState: TransportStateSchema,
  transportMessage: z.string().nullable(),
  rateLimitedUntilMs: z.number().int().nullable(),
  marketSession: MarketSessionStateSchema,
  marketSessionLabel: z.string(),
  equityMarketSession: EquityMarketSessionStateSchema.optional(),
  equityMarketSessionLabel: z.string().optional(),
  equityCapabilities: z
    .object({
      hasPlaceEquityOrder: z.boolean(),
      hasCancelEquityOrder: z.boolean(),
      hasGetEquityOrders: z.boolean(),
      hasReplaceEquityOrder: z.boolean(),
      hasReviewEquityOrder: z.boolean(),
    })
    .optional(),
  policy: RiskPolicySchema,
  effectiveCaps: z.object({
    maxOrderNotionalCents: z.number().int(),
    maxDailyOpenNotionalCents: z.number().int(),
    maxContractsPerOrder: z.number().int().nullable(),
    source: z.enum(['ACCOUNT_PCT', 'FIXED']),
    basisNetLiqCents: z.number().int(),
    basisOptionsBpCents: z.number().int(),
  }),
  accounts: z.array(AccountSchema),
  activeAccountNumber: z.string().nullable(),
  portfolio: PortfolioSummarySchema.nullable(),
  portfolioSparkline: z.array(z.number()),
  optionPositions: z.array(OptionPositionSchema),
  equityPositions: z.array(EquityPositionSchema),
  brokerOrders: z.array(BrokerOrderSchema),
  equityOrders: z.array(EquityBrokerOrderSchema).default([]),
  localOrders: z.array(LocalOrderRecordSchema),
  activeChain: ChainSnapshotSchema.nullable(),
  dailyOpenNotionalUsedCents: z.number().int(),
  priceTriggers: z.array(PriceTriggerSchema).default([]),
  underlyingQuotes: z.record(z.number().int()).default({}),
  underlyingQuoteDetails: z.record(UnderlyingQuoteDetailSchema).optional(),
  marketPulse: z.array(IndexQuotePulseSchema).optional(),
  watchlistSymbols: z.array(z.string()).optional(),
  optionWatchlistIds: z.array(z.string()).optional(),
  activeEarnings: EarningsAlertInfoSchema.nullable().optional(),
  realizedPnl: RealizedPnlSummarySchema.nullable().optional(),
  pendingApprovalsCount: z.number().int().nonnegative().optional(),
  serverWatchdogGap: ServerWatchdogGapSchema.nullable().optional(),
  executionScorecard: ExecutionScorecardSchema.nullable().optional(),
});
export type CockpitSnapshot = z.infer<typeof CockpitSnapshotSchema>;

export const ChartIntervalSchema = z.enum([
  '15second',
  '30second',
  'minute',
  '5minute',
  '10minute',
  '15minute',
  '30minute',
  'hour',
  '4hour',
  'day',
  'week',
  'month',
]);
export type ChartInterval = z.infer<typeof ChartIntervalSchema>;

export const ChartBoundsSchema = z.enum(['regular', 'extended', '24_5']);
export type ChartBounds = z.infer<typeof ChartBoundsSchema>;

export const CandleBarSchema = z.object({
  timeSec: z.number().int().positive(),
  open: z.number().positive(),
  high: z.number().positive(),
  low: z.number().positive(),
  close: z.number().positive(),
  volume: z.number().nonnegative(),
});
export type CandleBar = z.infer<typeof CandleBarSchema>;

export const SymbolCandlesSchema = z.object({
  symbol: z.string().min(1),
  interval: ChartIntervalSchema,
  bounds: ChartBoundsSchema,
  bars: z.array(CandleBarSchema),
  asOfMs: z.number().int().nonnegative(),
});
export type SymbolCandles = z.infer<typeof SymbolCandlesSchema>;

export const ChartsCandlesResponseSchema = z.object({
  ok: z.literal(true),
  interval: ChartIntervalSchema,
  bounds: ChartBoundsSchema,
  charts: z.record(z.string(), SymbolCandlesSchema),
  transportReady: z.boolean().optional(),
});
export type ChartsCandlesResponse = z.infer<typeof ChartsCandlesResponseSchema>;

export const QuoteDeltaPayloadSchema = z.object({
  serverNowMs: z.number().int(),
  lastPollSuccessMs: z.number().int().nullable(),
  lastQuotePollSuccessMs: z.number().int().nullable().optional(),
  activeAccountNumber: z.string().nullable().optional(),
  optionQuotes: z.array(OptionContractQuoteSchema),
  underlyingQuotes: z.record(z.number().int()),
  underlyingQuoteDetails: z.record(UnderlyingQuoteDetailSchema).optional(),
  activeChainUpdate: z
    .object({
      symbol: z.string().min(1),
      selectedExpiration: z.string().min(1),
      asOfMs: z.number().int(),
      underlyingPriceSubCents: z.number().int().optional(),
      underlyingChangePct: z.number().optional(),
      underlyingSparkline: z.array(z.number()).optional(),
    })
    .optional(),
  optionPositions: z.array(OptionPositionSchema).optional(),
  equityPositions: z.array(EquityPositionSchema).optional(),
  priceTriggers: z.array(PriceTriggerSchema).optional(),
});
export type QuoteDeltaPayload = z.infer<typeof QuoteDeltaPayloadSchema>;

export const OrderStateDeltaPayloadSchema = z.object({
  serverNowMs: z.number().int(),
  activeAccountNumber: z.string().nullable(),
  brokerOrders: z.array(BrokerOrderSchema),
  optionPositions: z.array(OptionPositionSchema),
  equityOrders: z.array(EquityBrokerOrderSchema).optional(),
  equityPositions: z.array(EquityPositionSchema).optional(),
});
export type OrderStateDeltaPayload = z.infer<typeof OrderStateDeltaPayloadSchema>;

export const WsServerMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('SNAPSHOT'), data: CockpitSnapshotSchema }),
  z.object({ type: z.literal('QUOTE_DELTA'), data: QuoteDeltaPayloadSchema }),
  z.object({ type: z.literal('ORDER_STATE_DELTA'), data: OrderStateDeltaPayloadSchema }),
  z.object({ type: z.literal('ORDER_UPDATE'), data: LocalOrderRecordSchema }),
  z.object({
    type: z.literal('TOAST'),
    data: z.object({
      id: z.string(),
      level: z.enum(['info', 'success', 'warning', 'error']),
      title: z.string(),
      detail: z.string().optional(),
      tsMs: z.number().int(),
    }),
  }),
  z.object({ type: z.literal('HEARTBEAT'), serverNowMs: z.number().int() }),
]);
export type WsServerMessage = z.infer<typeof WsServerMessageSchema>;

// ---------------------------------------------------------------------------
// Dedicated Charting GEX Profile & System Update Status Contracts
// ---------------------------------------------------------------------------

export const GexStrikeLevelSchema = z.object({
  strikeSubCents: z.number().int().positive(),
  callGexDollars: z.number(),
  putGexDollars: z.number(),
  netGexDollars: z.number(),
  callOpenInterest: z.number().int().nonnegative(),
  putOpenInterest: z.number().int().nonnegative(),
  callVolume: z.number().int().nonnegative(),
  putVolume: z.number().int().nonnegative(),
});
export type GexStrikeLevel = z.infer<typeof GexStrikeLevelSchema>;

export const GexProfileResponseSchema = z.object({
  ok: z.literal(true),
  symbol: z.string().min(1),
  spotSubCents: z.number().int().nonnegative(),
  expirationsIncluded: z.array(z.string()),
  availableExpirations: z.array(z.string()),
  netGexDollars: z.number(),
  callWallStrikeSubCents: z.number().int().positive().nullable(),
  putWallStrikeSubCents: z.number().int().positive().nullable(),
  gammaFlipStrikeSubCents: z.number().int().positive().nullable(),
  maxPainStrikeSubCents: z.number().int().positive().nullable(),
  topOiStrikeSubCents: z.number().int().positive().nullable(),
  strikes: z.array(GexStrikeLevelSchema),
  asOfMs: z.number().int(),
});
export type GexProfileResponse = z.infer<typeof GexProfileResponseSchema>;

export const SystemUpdateStatusSchema = z.object({
  ok: z.literal(true),
  currentVersion: z.string().min(1),
  latestVersion: z.string().min(1).nullable(),
  updateAvailable: z.boolean(),
  releaseName: z.string().nullable(),
  releaseUrl: z.string().nullable(),
  releaseDate: z.string().nullable(),
  releaseNotesSummary: z.string().nullable(),
  checkedAtMs: z.number().int(),
  checkFailed: z.boolean(),
});
export type SystemUpdateStatus = z.infer<typeof SystemUpdateStatusSchema>;
