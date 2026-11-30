import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { CapStack } from "../lib/cap-stack.js";
import { CONFIG } from "../lib/config.js";

let template: Template;

beforeAll(() => {
	const app = new cdk.App();
	const stack = new CapStack(app, "TestStack", {
		env: { account: "123456789012", region: CONFIG.region },
	});
	template = Template.fromStack(stack);
});

describe("Auth", () => {
	it("没配联邦时只有 Cognito 自己的账号,email 不可变", () => {
		template.resourceCountIs("AWS::Cognito::UserPoolIdentityProvider", 0);
		template.hasResourceProperties("AWS::Cognito::UserPool", {
			Schema: [{ Name: "email", Mutable: false, Required: true }],
		});
	});

	it("配了联邦时接入 OIDC 身份源,secret 走动态引用,限制联邦用户的邮箱域名", () => {
		const app = new cdk.App({
			context: {
				federationIssuer: "https://idp.example.com",
				federationClientId: "cap-client",
				federationClientSecretName: "cap/federation-client-secret",
				federationName: "CompanySSO",
				federationEmailDomain: "example.com",
			},
		});
		const stack = new CapStack(app, "FedStack", {
			env: { account: "123456789012", region: CONFIG.region },
		});
		const fed = Template.fromStack(stack);
		fed.hasResourceProperties("AWS::Cognito::UserPoolIdentityProvider", {
			ProviderName: "CompanySSO",
			ProviderType: "OIDC",
			AttributeMapping: { email: "email", preferred_username: "sub" },
		});
		const provider = Object.values(
			fed.findResources("AWS::Cognito::UserPoolIdentityProvider"),
		)[0];
		expect(
			JSON.stringify(provider?.Properties.ProviderDetails.client_secret),
		).toContain("{{resolve:secretsmanager:cap/federation-client-secret");
		fed.hasResourceProperties("AWS::Cognito::UserPoolClient", {
			SupportedIdentityProviders: ["COGNITO", "CompanySSO"],
		});
		fed.hasResourceProperties("AWS::Cognito::UserPool", {
			Schema: [{ Name: "email", Mutable: true, Required: true }],
			LambdaConfig: { PreSignUp: {} },
		});
		fed.hasResourceProperties("AWS::Lambda::Function", {
			Environment: { Variables: { EMAIL_DOMAIN: "example.com" } },
		});
		const web = Object.values(fed.findResources("AWS::ECS::TaskDefinition"))
			.flatMap(
				(def) =>
					def.Properties.ContainerDefinitions[0].Environment as {
						Name: string;
						Value: unknown;
					}[],
			)
			.find((entry) => entry.Name === "OIDC_IDENTITY_PROVIDER");
		expect(web?.Value).toBe("CompanySSO");
	});

	it("MFA 默认可选；context requireMfa=true 时强制 TOTP", () => {
		template.hasResourceProperties("AWS::Cognito::UserPool", {
			MfaConfiguration: "OPTIONAL",
			EnabledMfas: ["SOFTWARE_TOKEN_MFA"],
		});

		const app = new cdk.App({ context: { requireMfa: "true" } });
		const stack = new CapStack(app, "MfaStack", {
			env: { account: "123456789012", region: CONFIG.region },
		});
		Template.fromStack(stack).hasResourceProperties("AWS::Cognito::UserPool", {
			MfaConfiguration: "ON",
			EnabledMfas: ["SOFTWARE_TOKEN_MFA"],
		});
	});

	it("建一个以邮箱登录、自助验证邮箱的 user pool", () => {
		template.hasResourceProperties("AWS::Cognito::UserPool", {
			UsernameAttributes: ["email"],
			AutoVerifiedAttributes: ["email"],
		});
	});

	it("app client 带 secret 且只开 authorization code flow", () => {
		template.hasResourceProperties("AWS::Cognito::UserPoolClient", {
			GenerateSecret: true,
			AllowedOAuthFlows: ["code"],
		});
	});

	it("回调 URL 指向 NextAuth 的 oidc callback 路径", () => {
		const clients = Object.values(
			template.findResources("AWS::Cognito::UserPoolClient"),
		);
		const json = JSON.stringify(clients);
		expect(json).toContain("/api/auth/callback/oidc");
		expect(json).not.toContain("/api/auth/callback/cognito");
	});

	it("有 hosted UI 域名", () => {
		template.resourceCountIs("AWS::Cognito::UserPoolDomain", 1);
	});

	it("禁止自助注册，只允许管理员创建用户", () => {
		template.hasResourceProperties("AWS::Cognito::UserPool", {
			AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
		});
	});
});
