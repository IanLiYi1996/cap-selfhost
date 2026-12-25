import Foundation
import Testing
@testable import CapKit

@Suite struct SummaryMarkdownTests {
    @Test func splitsMeetingMinutesIntoBlocks() {
        let minutes = """
        概述

        本次会议评审派单方案，
        目的是确定分工。

        ## 要点

        ### 派单算法
        - 体验模式按**路程**排序
          - 约 97% 订单可直接插入
        1. 先预排空闲时间
        2) 再小范围重排

        ## 待办
        - [ ] 项目组：做甘特图（月底前）
        **待定问题**
        * 农村与城区差异
        """
        #expect(SummaryMarkdown.blocks(minutes) == [
            .paragraph("概述"),
            .paragraph("本次会议评审派单方案，目的是确定分工。"),
            .heading(level: 2, text: "要点"),
            .heading(level: 3, text: "派单算法"),
            .bullet(depth: 0, text: "体验模式按**路程**排序"),
            .bullet(depth: 1, text: "约 97% 订单可直接插入"),
            .numbered(number: "1", depth: 0, text: "先预排空闲时间"),
            .numbered(number: "2", depth: 0, text: "再小范围重排"),
            .heading(level: 2, text: "待办"),
            .bullet(depth: 0, text: "项目组：做甘特图（月底前）"),
            .heading(level: 3, text: "待定问题"),
            .bullet(depth: 0, text: "农村与城区差异"),
        ])
    }

    @Test func keepsPlainSummariesAsParagraphs() {
        #expect(SummaryMarkdown.blocks("I review\nthe proposal.\n\nThen we ship it.") == [
            .paragraph("I review the proposal."),
            .paragraph("Then we ship it."),
        ])
        #expect(SummaryMarkdown.blocks("#hashtag is not a heading") == [.paragraph("#hashtag is not a heading")])
        #expect(SummaryMarkdown.blocks("2026 was a year") == [.paragraph("2026 was a year")])
    }
}
