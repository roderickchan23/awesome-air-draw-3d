/**
 * 1 Euro Filter (Casiez et al., CHI 2012) for low-latency jitter reduction.
 * Operates on a single scalar signal; timestamps are in seconds.
 */
export class OneEuroFilter {
  private minCutoff: number;
  private beta: number;
  private dCutoff: number;
  private prevValue: number | null = null;
  private prevDerivative = 0;
  private prevTime: number | null = null;

  constructor(minCutoff = 1.2, beta = 0.05, dCutoff = 1.0) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
  }

  configure(minCutoff: number, beta: number, dCutoff = this.dCutoff): void {
    this.minCutoff = Math.max(0.001, minCutoff);
    this.beta = Math.max(0, beta);
    this.dCutoff = Math.max(0.001, dCutoff);
  }

  reset(): void {
    this.prevValue = null;
    this.prevDerivative = 0;
    this.prevTime = null;
  }

  private static alpha(cutoff: number, dt: number): number {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / Math.max(dt, 1e-6));
  }

  filter(value: number, timestampSeconds: number): number {
    if (!Number.isFinite(value)) return this.prevValue ?? value;
    if (this.prevValue === null || this.prevTime === null) {
      this.prevValue = value;
      this.prevTime = timestampSeconds;
      return value;
    }
    const dt = Math.max(timestampSeconds - this.prevTime, 1e-4);
    const derivative = (value - this.prevValue) / dt;
    const alphaD = OneEuroFilter.alpha(this.dCutoff, dt);
    this.prevDerivative = alphaD * derivative + (1 - alphaD) * this.prevDerivative;

    const cutoff = this.minCutoff + this.beta * Math.abs(this.prevDerivative);
    const alpha = OneEuroFilter.alpha(cutoff, dt);
    const result = alpha * value + (1 - alpha) * this.prevValue;

    this.prevValue = result;
    this.prevTime = timestampSeconds;
    return result;
  }
}

export class OneEuroFilter2D {
  private readonly x: OneEuroFilter;
  private readonly y: OneEuroFilter;

  constructor(minCutoff = 1.2, beta = 0.05, dCutoff = 1.0) {
    this.x = new OneEuroFilter(minCutoff, beta, dCutoff);
    this.y = new OneEuroFilter(minCutoff, beta, dCutoff);
  }

  configure(minCutoff: number, beta: number, dCutoff = 1.0): void {
    this.x.configure(minCutoff, beta, dCutoff);
    this.y.configure(minCutoff, beta, dCutoff);
  }

  reset(): void {
    this.x.reset();
    this.y.reset();
  }

  filter(x: number, y: number, timestampSeconds: number): { x: number; y: number } {
    return {
      x: this.x.filter(x, timestampSeconds),
      y: this.y.filter(y, timestampSeconds)
    };
  }
}
