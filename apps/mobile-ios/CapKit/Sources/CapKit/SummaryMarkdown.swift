import Foundation

/// The block structure of an AI summary. Meeting summaries are Markdown
/// minutes (headings, bullet lists, paragraphs); SwiftUI's `Text` renders
/// only inline Markdown, so the blocks are laid out by the app and each
/// block's text keeps its inline formatting.
public enum SummaryBlock: Equatable, Sendable {
    case heading(level: Int, text: String)
    case bullet(depth: Int, text: String)
    case numbered(number: String, depth: Int, text: String)
    case paragraph(String)
}

public enum SummaryMarkdown {
    public static func blocks(_ markdown: String) -> [SummaryBlock] {
        var blocks: [SummaryBlock] = []
        var paragraph: [String] = []

        func flushParagraph() {
            let text = paragraph.dropFirst().reduce(paragraph.first ?? "") { joined, next in
                joined + (needsSpace(joined.last, next.first) ? " " : "") + next
            }.trimmingCharacters(in: .whitespaces)
            if !text.isEmpty { blocks.append(.paragraph(text)) }
            paragraph.removeAll()
        }

        for raw in markdown.replacingOccurrences(of: "\r\n", with: "\n").split(separator: "\n", omittingEmptySubsequences: false) {
            let line = String(raw)
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty {
                flushParagraph()
                continue
            }
            let depth = indentDepth(line)

            if let heading = heading(trimmed) {
                flushParagraph()
                blocks.append(heading)
            } else if let text = bulletText(trimmed) {
                flushParagraph()
                blocks.append(.bullet(depth: depth, text: text))
            } else if let numbered = numberedText(trimmed) {
                flushParagraph()
                blocks.append(.numbered(number: numbered.number, depth: depth, text: numbered.text))
            } else if let text = boldHeading(trimmed) {
                // A line that is only bold text works as a heading in the
                // summaries models write.
                flushParagraph()
                blocks.append(.heading(level: 3, text: text))
            } else {
                paragraph.append(trimmed)
            }
        }
        flushParagraph()
        return blocks
    }

    /// Chinese and Japanese lines join without a space; Latin ones with one.
    private static func needsSpace(_ left: Character?, _ right: Character?) -> Bool {
        guard let left, let right else { return false }
        return !isCJK(left) && !isCJK(right)
    }

    private static func isCJK(_ character: Character) -> Bool {
        character.unicodeScalars.contains { scalar in
            switch scalar.value {
            case 0x3000...0x30FF, 0x3400...0x4DBF, 0x4E00...0x9FFF, 0xF900...0xFAFF, 0xFF00...0xFFEF: true
            default: false
            }
        }
    }

    private static func indentDepth(_ line: String) -> Int {
        var spaces = 0
        for character in line {
            if character == " " { spaces += 1 } else if character == "\t" { spaces += 4 } else { break }
        }
        return min(spaces / 2, 3)
    }

    private static func heading(_ line: String) -> SummaryBlock? {
        let hashes = line.prefix(while: { $0 == "#" }).count
        guard (1...6).contains(hashes) else { return nil }
        let rest = line.dropFirst(hashes)
        guard rest.first == " " else { return nil }
        let text = rest.trimmingCharacters(in: .whitespaces)
        return text.isEmpty ? nil : .heading(level: hashes, text: stripChecklist(text))
    }

    private static func bulletText(_ line: String) -> String? {
        for marker in ["- ", "* ", "+ ", "• "] where line.hasPrefix(marker) {
            let text = String(line.dropFirst(marker.count)).trimmingCharacters(in: .whitespaces)
            return text.isEmpty ? nil : stripChecklist(text)
        }
        return nil
    }

    private static func numberedText(_ line: String) -> (number: String, text: String)? {
        let digits = line.prefix(while: \.isNumber)
        guard !digits.isEmpty, digits.count <= 3 else { return nil }
        let rest = line.dropFirst(digits.count)
        guard let mark = rest.first, mark == "." || mark == ")", rest.dropFirst().first == " " else { return nil }
        let text = rest.dropFirst(2).trimmingCharacters(in: .whitespaces)
        return text.isEmpty ? nil : (number: String(digits), text: text)
    }

    private static func boldHeading(_ line: String) -> String? {
        guard line.count > 4, line.hasPrefix("**"), line.hasSuffix("**") else { return nil }
        let inner = String(line.dropFirst(2).dropLast(2))
        guard !inner.contains("**") else { return nil }
        return inner.trimmingCharacters(in: CharacterSet(charactersIn: " :：")).isEmpty ? nil : inner.trimmingCharacters(in: .whitespaces)
    }

    /// Task-list boxes ("[ ] owner: task") read as plain list items.
    private static func stripChecklist(_ text: String) -> String {
        for box in ["[ ] ", "[x] ", "[X] "] where text.hasPrefix(box) {
            return String(text.dropFirst(box.count))
        }
        return text
    }
}
