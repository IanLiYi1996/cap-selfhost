import * as cdk from "aws-cdk-lib";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { Construct } from "constructs";

export interface AuthProps {
	/** App CloudFront 的 https URL */
	readonly appUrl: string;
	/** hosted UI 域名前缀，必须全局唯一 */
	readonly domainPrefix: string;
	/** 强制每个用户绑定 TOTP 动态码（cdk.json 的 context `requireMfa`）。
	 * 联邦登录（例如公司 IdP）的用户由 IdP 自己做 MFA，不受影响。 */
	readonly requireMfa?: boolean;
	/** 公司 IdP(公司 SSO)作为 Cognito 的 OIDC 身份源。 */
	readonly federation?: Federation;
}

export interface Federation {
	/** 身份源在 Cognito 里的名字,也是登录时 identity_provider 的值 */
	readonly name: string;
	readonly issuer: string;
	readonly clientId: string;
	/** 存放 client secret 的 Secrets Manager secret 名(CloudFormation 动态引用,不落模板) */
	readonly clientSecretName: string;
	readonly scopes: string[];
	/** 只允许这个域名的邮箱通过联邦登录建号,例如 amazon.com */
	readonly emailDomain?: string;
}

/** 从 context 读联邦配置;issuer、clientId、secret 三者齐了才启用。 */
export function federationFromContext(node: {
	tryGetContext(key: string): unknown;
}): Federation | undefined {
	const get = (key: string) => {
		const value = node.tryGetContext(key);
		return typeof value === "string" && value.trim() ? value.trim() : undefined;
	};
	const issuer = get("federationIssuer");
	const clientId = get("federationClientId");
	const clientSecretName = get("federationClientSecretName");
	if (!issuer || !clientId || !clientSecretName) return undefined;
	return {
		name: get("federationName") ?? "SSO",
		issuer,
		clientId,
		clientSecretName,
		scopes: (get("federationScopes") ?? "openid")
			.split(/[\s,]+/)
			.filter(Boolean),
		emailDomain: get("federationEmailDomain"),
	};
}

/**
 * 联邦用户第一次登录时 Cognito 自动建号;这里按 emailDomain 拒绝其他域名的邮箱。
 * (autoVerifyEmail 对联邦用户不生效,Cognito 仍会把 email_verified 记成 false;
 * 应用改为信任 id token 里 identities 记录的、配置好的上游身份源,见 oidc-email.ts。)
 */
const PRE_SIGN_UP = `
exports.handler = async (event) => {
  if (event.triggerSource !== "PreSignUp_ExternalProvider") return event;
  const email = String(event.request.userAttributes.email || "").toLowerCase();
  const domain = (process.env.EMAIL_DOMAIN || "").toLowerCase();
  if (!email) throw new Error("Your identity provider did not send an email address.");
  if (domain && !email.endsWith("@" + domain)) throw new Error("This account is not allowed to sign in.");
  return event;
};
`;

export class Auth extends Construct {
	readonly userPool: cognito.UserPool;
	readonly client: cognito.UserPoolClient;
	readonly clientSecretParameter: secretsmanager.Secret;
	/** 联邦身份源名;设了时应用登录直接跳到它,不经过 Cognito 登录页 */
	readonly identityProvider: string | undefined;

	constructor(scope: Construct, id: string, props: AuthProps) {
		super(scope, id);

		this.userPool = new cognito.UserPool(this, "UserPool", {
			signInAliases: { email: true },
			autoVerify: { email: true },
			selfSignUpEnabled: false,
			// Cognito 自带发信，每日 50 封上限，小团队够用；
			// 这样注册验证码不依赖 SES，也就绕开了 SES 沙箱。
			email: cognito.UserPoolEmail.withCognito(),
			standardAttributes: {
				// 联邦登录每次都会把 IdP 的属性同步过来,不可变的 email 会让第二次登录失败。
				// 用户池建好后改不了,所以只在一开始就配了联邦的部署里设成可变。
				email: { required: true, mutable: Boolean(props.federation) },
			},
			passwordPolicy: {
				minLength: 12,
				requireLowercase: true,
				requireUppercase: true,
				requireDigits: true,
				requireSymbols: false,
			},
			mfa: props.requireMfa ? cognito.Mfa.REQUIRED : cognito.Mfa.OPTIONAL,
			mfaSecondFactor: { sms: false, otp: true },
			accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
			removalPolicy: cdk.RemovalPolicy.RETAIN,
		});

		this.userPool.addDomain("HostedUi", {
			cognitoDomain: { domainPrefix: props.domainPrefix },
		});

		const federation = props.federation;
		let provider: cognito.UserPoolIdentityProviderOidc | undefined;
		if (federation) {
			provider = new cognito.UserPoolIdentityProviderOidc(this, "Federation", {
				userPool: this.userPool,
				name: federation.name,
				clientId: federation.clientId,
				clientSecret: cdk.SecretValue.secretsManager(
					federation.clientSecretName,
				).unsafeUnwrap(),
				issuerUrl: federation.issuer,
				scopes: federation.scopes,
				attributeRequestMethod: cognito.OidcAttributeRequestMethod.GET,
				attributeMapping: {
					email: cognito.ProviderAttribute.other("email"),
					preferredUsername: cognito.ProviderAttribute.other("sub"),
				},
			});
			const preSignUp = new lambda.Function(this, "PreSignUp", {
				runtime: lambda.Runtime.NODEJS_22_X,
				handler: "index.handler",
				code: lambda.Code.fromInline(PRE_SIGN_UP),
				environment: { EMAIL_DOMAIN: federation.emailDomain ?? "" },
				timeout: cdk.Duration.seconds(5),
			});
			this.userPool.addTrigger(
				cognito.UserPoolOperation.PRE_SIGN_UP,
				preSignUp,
			);
		}
		this.identityProvider = federation?.name;

		this.client = this.userPool.addClient("WebClient", {
			supportedIdentityProviders: [
				cognito.UserPoolClientIdentityProvider.COGNITO,
				...(federation
					? [cognito.UserPoolClientIdentityProvider.custom(federation.name)]
					: []),
			],
			generateSecret: true,
			authFlows: { userSrp: true },
			oAuth: {
				flows: { authorizationCodeGrant: true },
				scopes: [
					cognito.OAuthScope.OPENID,
					cognito.OAuthScope.EMAIL,
					cognito.OAuthScope.PROFILE,
				],
				callbackUrls: [`${props.appUrl}/api/auth/callback/oidc`],
				logoutUrls: [`${props.appUrl}/login`],
			},
			preventUserExistenceErrors: true,
		});

		if (provider) this.client.node.addDependency(provider);

		this.clientSecretParameter = new secretsmanager.Secret(
			this,
			"ClientSecret",
			{
				secretStringValue: this.client.userPoolClientSecret,
			},
		);
	}

	get issuer(): string {
		const stack = cdk.Stack.of(this);
		return `https://cognito-idp.${stack.region}.amazonaws.com/${this.userPool.userPoolId}`;
	}
}
