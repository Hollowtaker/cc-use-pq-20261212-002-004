import type { Approval, Calibration, Counter, Entry, PeriodStatement } from "../src/container/model.js";
import { encodePack } from "../src/container/pack.js";

export const target = { site: "PARK-A", period: 7, purpose: "cooling" } as const;
export const approval = (extend: Partial<Approval> = {}): Approval => (
  { kind: "approval", ...target, water: "rain", validFrom: 0, validUntil: 20, revision: 2,
    maximum: 100, ...extend }
);
export const calibration = (extend: Partial<Calibration> = {}): Calibration => (
  { kind: "calibration", site: target.site, period: target.period, meter: "M-IN", revision: 3,
    validFrom: 0, validUntil: 20, numerator: 2, denominator: 1, direction: "intake", ...extend }
);
export const counter = (extend: Partial<Counter> = {}): Counter => (
  { kind: "counter", ...target, meter: "M-IN", minute: 0, value: 10, calibration: 3,
    direction: "intake", water: "rain", ...extend }
);
export const statement = (extend: Partial<PeriodStatement> = {}): PeriodStatement => (
  { kind: "statement", ...target, start: 0, end: 20, openingStock: 3, closingStock: 18,
    maximumDeficit: 0, ...extend }
);
export const out = (extend: Partial<Counter> = {}): Counter =>
  counter({ direction: "discharge", meter: "M-OUT", value: 2, ...extend });
export const outCalibration = (extend: Partial<Calibration> = {}): Calibration =>
  calibration({ direction: "discharge", meter: "M-OUT", numerator: 1, ...extend });

export const fixture = (): Entry[] => [
  approval(), calibration(), outCalibration(), statement(),
  counter(), counter({ minute: 10, value: 16 }), counter({ minute: 20, value: 20 }),
  out(), out({ minute: 10, value: 6 }), out({ minute: 20, value: 7 }),
];
export const complete = () => encodePack(8, fixture());
