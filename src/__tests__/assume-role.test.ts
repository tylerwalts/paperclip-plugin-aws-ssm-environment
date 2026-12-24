import { afterEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { STSClient, AssumeRoleCommand } from "@aws-sdk/nested-clients/sts";
import { credentialsFor, resetCredentialProviderCache } from "../ssm-client.js";
import { parseSsmDriverConfig } from "../config.js";

const stsMock = mockClient(STSClient);
const ROLE = "arn:aws:iam::123456789012:role/skynet-bastion-operator";

afterEach(() => {
  stsMock.reset();
  resetCredentialProviderCache();
});

describe("assumeRoleArn credentials", () => {
  it("uses the default chain when neither a profile nor a role is set", () => {
    expect(credentialsFor({ region: "us-west-2", awsProfile: null })).toBeUndefined();
  });

  it("assumes the role and returns its credentials", async () => {
    stsMock.on(AssumeRoleCommand).resolves({
      Credentials: {
        AccessKeyId: "ASIAEXAMPLE",
        SecretAccessKey: "secret",
        SessionToken: "token",
        Expiration: new Date(Date.now() + 3_600_000),
      },
    });
    const provider = credentialsFor({ region: "us-west-2", awsProfile: null, assumeRoleArn: ROLE });
    const creds = await provider!();
    expect(creds.accessKeyId).toBe("ASIAEXAMPLE");
    const calls = stsMock.commandCalls(AssumeRoleCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input.RoleArn).toBe(ROLE);
  });

  it("reuses one provider per region, profile and role, so STS is not called per command", () => {
    const a = credentialsFor({ region: "us-west-2", awsProfile: "p", assumeRoleArn: ROLE });
    const b = credentialsFor({ region: "us-west-2", awsProfile: "p", assumeRoleArn: ROLE });
    const c = credentialsFor({ region: "us-west-2", awsProfile: "p", assumeRoleArn: null });
    expect(a).toBe(b);
    expect(c).not.toBe(a);
  });
});

describe("assumeRoleArn config", () => {
  const base = { region: "us-west-2", tagKey: "PaperclipAgent", tagValue: "x", remoteWorkspacePath: "/opt/paperclip" };

  it("is optional and normalizes empty to null", () => {
    expect(parseSsmDriverConfig(base).config?.assumeRoleArn).toBeNull();
    expect(parseSsmDriverConfig({ ...base, assumeRoleArn: "  " }).config?.assumeRoleArn).toBeNull();
  });

  it("accepts a role ARN and rejects anything else", () => {
    expect(parseSsmDriverConfig({ ...base, assumeRoleArn: ROLE }).config?.assumeRoleArn).toBe(ROLE);
    const bad = parseSsmDriverConfig({ ...base, assumeRoleArn: "skynet-bastion-operator" });
    expect(bad.ok).toBe(false);
    expect(bad.errors?.[0]).toMatch(/assumeRoleArn/);
  });
});
