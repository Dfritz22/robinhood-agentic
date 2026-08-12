/**
 * File-persisted OAuth client provider for the Robinhood MCP connection.
 *
 * Persists the dynamically-registered client, tokens, and PKCE verifier to a
 * local gitignored JSON file so you authenticate once and later runs reuse the
 * refresh token instead of prompting again. This is a local dev convenience;
 * a production deployment should use an OS keychain or secret store.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";

interface PersistedAuth {
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
  state?: string;
}

export class FileOAuthClientProvider implements OAuthClientProvider {
  private data: PersistedAuth = {};

  constructor(
    private readonly _redirectUrl: string,
    private readonly _clientMetadata: OAuthClientMetadata,
    private readonly storePath: string,
    private readonly onRedirect: (url: URL) => void,
  ) {
    if (existsSync(storePath)) {
      try {
        this.data = JSON.parse(readFileSync(storePath, "utf8")) as PersistedAuth;
      } catch {
        this.data = {};
      }
    }
  }

  private persist(): void {
    writeFileSync(this.storePath, JSON.stringify(this.data, null, 2), {
      mode: 0o600,
    });
  }

  get redirectUrl(): string {
    return this._redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return this._clientMetadata;
  }

  state(): string {
    if (!this.data.state) {
      this.data.state = randomUUID();
      this.persist();
    }
    return this.data.state;
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    return this.data.clientInformation;
  }

  saveClientInformation(info: OAuthClientInformationMixed): void {
    this.data.clientInformation = info;
    this.persist();
  }

  tokens(): OAuthTokens | undefined {
    return this.data.tokens;
  }

  saveTokens(tokens: OAuthTokens): void {
    this.data.tokens = tokens;
    this.persist();
  }

  redirectToAuthorization(authorizationUrl: URL): void {
    this.onRedirect(authorizationUrl);
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.data.codeVerifier = codeVerifier;
    this.persist();
  }

  codeVerifier(): string {
    if (!this.data.codeVerifier) {
      throw new Error("No code verifier saved");
    }
    return this.data.codeVerifier;
  }

  invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ): void {
    if (scope === "all") this.data = {};
    else if (scope === "client") delete this.data.clientInformation;
    else if (scope === "tokens") delete this.data.tokens;
    else if (scope === "verifier") delete this.data.codeVerifier;
    else if (scope === "discovery") delete this.data.state;
    this.persist();
  }
}
