import { ClientState, LoxoneClient, TokenPermission, type Control, type Logger, type StructureModel } from 'loxone-ts-client';
import { Resolver } from '../model/resolve';

/** Where the Miniserver is. */
/** After a change, how long a control's states must stay quiet before its new state counts as reached. */
const QUIET_MS = 800;

export interface MiniserverAddress {
  host: string;
  port: number;
  useTls?: boolean;
}

/** How a home signs in: a password (once, at sign-in, or for a local single-user server) or a token. */
export type HomeCredentials = { user: string; password: string } | { user: string; token: string };

export interface HomeOptions {
  /** Stable per user, so the Miniserver reuses this client's tokens. */
  clientUuid: string;
  clientInfo: string;
  logger?: Logger;
  /** The Loxone token changed (acquired or refreshed): keep it to connect again later. */
  onToken?: (token: string) => void;
  /** The token no longer works: the person must sign in again. */
  onTokenRejected?: () => void;
}

/** How long a first answer waits for the state burst after connecting. */
const SETTLE_WAIT_MS = 8_000;

/**
 * One person's live connection to the Miniserver, under their own Loxone user: the Miniserver itself
 * decides what they see (their structure file) and what they may operate. Kept open while in use,
 * so every state is known from the start and every change is seen as it happens.
 */
export class LoxoneHome {
  private client: LoxoneClient | null = null;
  private starting: Promise<void> | null = null;
  private resolverCache: Resolver | null = null;
  private settled: Promise<void> | null = null;
  private _connectedAt: Date | undefined;
  private _failure: Error | null = null;

  constructor(
    private readonly address: MiniserverAddress,
    private credentials: HomeCredentials,
    private readonly options: HomeOptions,
  ) {}

  public get user(): string {
    return this.credentials.user;
  }

  /** When the current connection got its states: values unchanged since are "known since" then. */
  public get connectedAt(): Date | undefined {
    return this._connectedAt;
  }

  /** The last connection failure, when not connected. */
  public get failure(): Error | null {
    return this._failure;
  }

  public get connected(): boolean {
    return this.client?.state === ClientState.Ready;
  }

  /** The Miniserver's own description (name, firmware). */
  public get info(): { name?: string; serial?: string; firmware?: string } {
    const ms = this.client?.structure?.msInfo as { msName?: string; serialNr?: string; swVersion?: string } | undefined;
    return { name: ms?.msName, serial: ms?.serialNr ?? this.client?.apiInfo?.serialNumber, firmware: this.client?.apiInfo?.version ?? ms?.swVersion };
  }

  /** Connects (once; later calls wait for the same) and waits for the first states. */
  public async ready(): Promise<void> {
    if (!this.starting) {
      this.starting = this.connect().catch((error: Error) => {
        this.starting = null;
        this._failure = error;
        throw error;
      });
    }
    await this.starting;
    await this.settled;
  }

  public get structure(): StructureModel {
    const s = this.client?.structure;
    if (!s) throw new Error('not connected to the Miniserver');
    return s;
  }

  public get resolver(): Resolver {
    if (!this.resolverCache) this.resolverCache = new Resolver(this.structure);
    return this.resolverCache;
  }

  /** Sends a command to a control (with the visualisation password for a secured one). */
  public async send(control: Control, command: string, visuPassword?: string): Promise<void> {
    const client = this.requireClient();
    if (visuPassword !== undefined) {
      const response = await client.securedControl(control, command, visuPassword);
      if (response.code !== undefined && response.code !== 200) {
        throw new Error(response.code === 401 || response.code === 403 ? 'the visualisation password was wrong' : `the Miniserver answered ${response.code}`);
      }
      return;
    }
    await client.control(control, command);
  }

  /** Whether a visualisation password is right (without operating anything). */
  public checkVisuPassword(password: string): Promise<boolean> {
    return this.requireClient().checkVisuPassword(password);
  }

  /**
   * Waits for the control to change after a command: until `settled` says the change is there, or,
   * once a state changed, until its states have been quiet for a moment (a control sends several
   * states one after the other, the one that matters not always first). True when anything changed
   * within `timeoutMs`.
   */
  public waitForChange(control: Control, timeoutMs: number, settled?: () => boolean): Promise<boolean> {
    const client = this.requireClient();
    return new Promise((resolve) => {
      let done = false;
      let changed = false;
      let quiet: NodeJS.Timeout | undefined;
      const subscription: { off?: () => void } = {};
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearTimeout(quiet);
        subscription.off?.();
        resolve(changed);
      };
      const timer = setTimeout(finish, timeoutMs);
      subscription.off = client.subscribe(
        control,
        () => {
          changed = true;
          if (settled?.()) return finish();
          clearTimeout(quiet);
          quiet = setTimeout(finish, QUIET_MS);
        },
        { emitCurrent: false },
      );
      if (done) subscription.off();
    });
  }

  /** The control's block history (`gethistory`): why it did what it did, when it keeps one. */
  public controlHistory(control: Control) {
    return this.requireClient().getControlHistory(control);
  }

  /** Disconnects; `keepToken` false also ends the token on the Miniserver (sign-out). */
  public async close(keepToken = true): Promise<void> {
    const client = this.client;
    this.client = null;
    this.starting = null;
    this.resolverCache = null;
    if (client) await client.disconnect(keepToken).catch(() => undefined);
  }

  private requireClient(): LoxoneClient {
    if (!this.client || this.client.state !== ClientState.Ready) throw new Error('not connected to the Miniserver');
    return this.client;
  }

  private async connect(): Promise<void> {
    const host = `${this.address.host}:${this.address.port}`;
    const password = 'password' in this.credentials ? this.credentials.password : '';
    const token = 'token' in this.credentials ? this.credentials.token : undefined;
    const client = new LoxoneClient(host, this.credentials.user, password, {
      useTls: this.address.useTls ?? false,
      ...(this.options.logger ? { logger: this.options.logger } : {}),
      auth: {
        permission: TokenPermission.App,
        clientUuid: this.options.clientUuid,
        clientInfo: this.options.clientInfo,
        onTokenChanged: (info) => {
          // From now on reconnect with the token, never with a password kept in memory.
          this.credentials = { user: this.credentials.user, token: info.token };
          this.options.onToken?.(info.token);
        },
      },
    });
    let settle: () => void = () => undefined;
    this.settled = new Promise<void>((resolve) => {
      settle = resolve;
      setTimeout(resolve, SETTLE_WAIT_MS).unref?.();
    });
    client.on('statesSettled', () => {
      this._connectedAt ??= new Date();
      settle();
    });
    client.on('ready', () => {
      this._failure = null;
    });
    client.on('structureChanged', () => {
      this.resolverCache = null;
    });
    client.on('disconnected', () => {
      this._connectedAt = undefined;
    });
    client.on('error', (error) => {
      this._failure = error;
    });
    try {
      await client.connect(token);
    } catch (error) {
      if (token && /auth|token|401|403|password/i.test((error as Error).message)) this.options.onTokenRejected?.();
      throw error;
    }
    this.client = client;
  }
}
