import type { WorkspaceStage } from '../utils/Constants';

export class Workspace {
  private currentStage: WorkspaceStage = 'draw';

  constructor(
    private readonly navButtons: HTMLElement,
    private readonly views: Record<WorkspaceStage, HTMLElement>,
    private readonly stage: HTMLElement,
    private readonly cameraPane: HTMLElement,
    private readonly drawingPane: HTMLElement,
    private readonly onStageChange?: (stage: WorkspaceStage) => void
  ) {
    navButtons.querySelectorAll<HTMLButtonElement>('[data-stage]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const stage = btn.dataset.stage as WorkspaceStage;
        this.setStage(stage);
        this.onStageChange?.(stage);
      });
    });
    this.setStage('draw');
  }

  setStage(stage: WorkspaceStage): void {
    this.currentStage = stage;
    const activeView = this.views[stage];
    for (const el of new Set(Object.values(this.views))) {
      el.classList.toggle('hidden', el !== activeView);
    }
    this.navButtons.querySelectorAll<HTMLButtonElement>('[data-stage]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.stage === stage);
      const num = btn.querySelector('.step-num');
      if (num) num.textContent = btn.dataset.stage === 'build' ? '02' : '01';
    });
    window.dispatchEvent(new Event('resize'));
  }

  getStage(): WorkspaceStage {
    return this.currentStage;
  }

  /** Overlay mode aligns camera and drawing 1:1; split mode shows them side by side. */
  setSplitView(split: boolean): void {
    this.stage.classList.toggle('split-view', split);
    this.stage.classList.toggle('overlay-view', !split);
    if (!split) {
      this.cameraPane.style.removeProperty('width');
      this.drawingPane.style.removeProperty('width');
    }
    window.dispatchEvent(new Event('resize'));
  }

  setStageAspect(aspect: number): void {
    this.stage.style.setProperty('--stage-aspect', aspect.toFixed(5));
    this.cameraPane.style.setProperty('--stage-aspect', aspect.toFixed(5));
    this.drawingPane.style.setProperty('--stage-aspect', aspect.toFixed(5));
  }
}
