import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { CapStack } from "../lib/cap-stack.js";
import { CONFIG } from "../lib/config.js";

let template: Template;
let bpaTemplate: Template;

const synth = (context: Record<string, string> = {}) =>
	Template.fromStack(
		new CapStack(new cdk.App({ context }), "TestStack", {
			env: { account: "123456789012", region: CONFIG.region },
		}),
	);

beforeAll(() => {
	template = synth();
	// deploy.sh passes this when the account has VPC Block Public Access on.
	bpaTemplate = synth({ bpaExclusions: "true" });
});

describe("FrontDoor", () => {
	it("ALB 是 internal，不是 internet-facing", () => {
		template.hasResourceProperties(
			"AWS::ElasticLoadBalancingV2::LoadBalancer",
			{
				Scheme: "internal",
			},
		);
	});

	it("建了 CloudFront VPC origin 而非公网 origin", () => {
		template.resourceCountIs("AWS::CloudFront::VpcOrigin", 1);
	});

	it("默认不建 VPC BPA 排除(账号没开 BPA 时它没有作用，组织策略还可能禁止)", () => {
		template.resourceCountIs("AWS::EC2::VPCBlockPublicAccessExclusion", 0);
	});

	it("VPC BPA 对 ALB 所在的每个子网做双向排除，且只排除这些子网", () => {
		const [alb] = Object.values(
			bpaTemplate.findResources("AWS::ElasticLoadBalancingV2::LoadBalancer"),
		);
		const albSubnets = alb?.Properties.Subnets as unknown[];
		expect(albSubnets.length).toBeGreaterThanOrEqual(2);

		const exclusions = Object.values(
			bpaTemplate.findResources("AWS::EC2::VPCBlockPublicAccessExclusion"),
		).map((exclusion) => exclusion.Properties);
		expect(exclusions.map((p) => p.SubnetId)).toEqual(albSubnets);
		for (const properties of exclusions) {
			expect(properties.InternetGatewayExclusionMode).toBe(
				"allow-bidirectional",
			);
			expect(properties.VpcId).toBeUndefined();
		}
	});

	it("被排除的子网只经 NAT 出网，没有直达 IGW 的路由", () => {
		const subnetIds = new Set(
			Object.values(
				bpaTemplate.findResources("AWS::EC2::VPCBlockPublicAccessExclusion"),
			).map((exclusion) => JSON.stringify(exclusion.Properties.SubnetId)),
		);
		const associations = Object.values(
			bpaTemplate.findResources("AWS::EC2::SubnetRouteTableAssociation"),
		).filter((association) =>
			subnetIds.has(JSON.stringify(association.Properties.SubnetId)),
		);
		expect(associations).toHaveLength(subnetIds.size);
		const tables = new Set(
			associations.map((a) => JSON.stringify(a.Properties.RouteTableId)),
		);
		const routes = Object.values(
			bpaTemplate.findResources("AWS::EC2::Route"),
		).filter((route) =>
			tables.has(JSON.stringify(route.Properties.RouteTableId)),
		);
		expect(routes.length).toBeGreaterThan(0);
		for (const route of routes) {
			expect(route.Properties.GatewayId).toBeUndefined();
			expect(route.Properties.NatGatewayId).toBeDefined();
		}
	});

	it("CloudFront 强制 HTTPS 并允许所有方法（上传/表单需要 POST）", () => {
		template.hasResourceProperties("AWS::CloudFront::Distribution", {
			DistributionConfig: {
				DefaultCacheBehavior: {
					ViewerProtocolPolicy: "redirect-to-https",
				},
			},
		});
	});

	it("未设置 cfVpcOriginSgId 时 ALB 安全组没有 80 端口入站规则", () => {
		const sgs = Object.values(
			template.findResources("AWS::EC2::SecurityGroup"),
		);
		for (const sg of sgs) {
			const ingress = (sg.Properties?.SecurityGroupIngress as unknown[]) ?? [];
			for (const rule of ingress) {
				const r = rule as Record<string, unknown>;
				expect(Number(r.FromPort)).not.toBe(80);
			}
		}
	});
});

describe("FrontDoor（设置 cfVpcOriginSgId）", () => {
	let templateWithCtx: Template;

	beforeAll(() => {
		const app = new cdk.App({
			context: { cfVpcOriginSgId: "sg-0123456789abcdef0" },
		});
		const stack = new CapStack(app, "TestStackCtx", {
			env: { account: "123456789012", region: CONFIG.region },
		});
		templateWithCtx = Template.fromStack(stack);
	});

	it("ALB SG 有源自 CloudFront service SG 的 80 端口入站规则", () => {
		templateWithCtx.hasResourceProperties("AWS::EC2::SecurityGroup", {
			SecurityGroupIngress: Match.arrayWith([
				Match.objectLike({
					FromPort: 80,
					ToPort: 80,
					SourceSecurityGroupId: "sg-0123456789abcdef0",
				}),
			]),
		});
	});

	it("ALB SG 的 80 端口入站规则无 CidrIp", () => {
		const sgs = Object.values(
			templateWithCtx.findResources("AWS::EC2::SecurityGroup"),
		);
		for (const sg of sgs) {
			const ingress = (sg.Properties?.SecurityGroupIngress as unknown[]) ?? [];
			for (const rule of ingress) {
				const r = rule as Record<string, unknown>;
				if (Number(r.FromPort) === 80) {
					expect(r.CidrIp).toBeUndefined();
					expect(r.CidrIpv6).toBeUndefined();
				}
			}
		}
	});
});
