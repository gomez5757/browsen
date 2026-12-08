interface Target {
  id: string;
  profileId: string;
  origin: string;
}

interface Popup extends Target { openerId: string }

/** One follow operation per session, armed before the authorized OAuth action. */
export class OAuthTargetFollow {
  private opener: Target | undefined;
  private popup: Target | undefined;
  private crossOrigin = false;
  private focus: string | undefined;

  get state() {
    return {
      phase: this.popup ? 'handover' as const : this.opener ? 'waiting_for_popup' as const : 'idle' as const,
      logicalFocus: this.focus,
      suspendObservation: this.opener !== undefined,
      crossOrigin: this.crossOrigin,
    };
  }

  arm(opener: Target): boolean {
    if (this.opener) return false;
    this.opener = { ...opener };
    this.focus = opener.id;
    return true;
  }

  opened(popup: Popup): boolean {
    if (this.popup || popup.id === this.opener?.id || popup.openerId !== this.opener?.id ||
        popup.profileId !== this.opener?.profileId) return false;
    this.popup = { ...popup };
    this.focus = popup.id;
    this.crossOrigin = popup.origin !== this.opener.origin;
    return true;
  }

  navigated(target: Target): void {
    if (target.id === this.popup?.id && target.profileId === this.popup.profileId) {
      this.crossOrigin ||= target.origin !== this.opener?.origin;
    }
  }

  closed(target: Pick<Target, 'id' | 'profileId'>): void {
    if (target.profileId !== this.opener?.profileId) return;
    if (target.id === this.opener.id) {
      this.focus = undefined;
      if (!this.popup) this.reset();
    } else if (target.id === this.popup?.id) {
      this.focus = this.focus === undefined ? undefined : this.opener.id;
      this.reset();
    }
  }

  cancelWaiting(): void {
    if (!this.popup) this.reset();
  }

  private reset(): void {
    this.opener = undefined;
    this.popup = undefined;
    this.crossOrigin = false;
  }
}
