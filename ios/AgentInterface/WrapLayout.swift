import SwiftUI

/// Lays children left to right and wraps to a new line when the row is full, like a flex-wrap container.
struct WrapLayout: Layout {
  var spacing: CGFloat = 8
  var lineSpacing: CGFloat = 8
  var alignment: HorizontalAlignment = .leading

  private struct Row {
    var items: [(index: Int, x: CGFloat, size: CGSize)] = []
    var width: CGFloat = 0
    var height: CGFloat = 0
    var y: CGFloat = 0
  }

  private func arrange(_ width: CGFloat, _ subviews: Subviews) -> (rows: [Row], widest: CGFloat, height: CGFloat) {
    guard !subviews.isEmpty else { return ([], 0, 0) }
    let childProposal = ProposedViewSize(width: width.isFinite ? width : nil, height: nil)
    var rows: [Row] = []
    var current = Row()
    var x: CGFloat = 0
    var widest: CGFloat = 0

    for (index, subview) in subviews.enumerated() {
      let size = subview.sizeThatFits(childProposal)
      if x > 0 && x + size.width > width {
        current.width = x - spacing
        widest = max(widest, current.width)
        let nextY = current.y + current.height + lineSpacing
        rows.append(current)
        current = Row(y: nextY)
        x = 0
      }
      current.items.append((index: index, x: x, size: size))
      current.height = max(current.height, size.height)
      x += size.width + spacing
    }
    current.width = max(0, x - spacing)
    widest = max(widest, current.width)
    rows.append(current)
    return (rows, widest, current.y + current.height)
  }

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    guard !subviews.isEmpty else { return .zero }
    let layout = arrange(proposal.width ?? .infinity, subviews)
    if alignment != .leading, let proposedWidth = proposal.width, proposedWidth.isFinite {
      return CGSize(width: max(proposedWidth, layout.widest), height: layout.height)
    }
    return CGSize(width: layout.widest, height: layout.height)
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    let layout = arrange(bounds.width, subviews)
    for row in layout.rows {
      let xOffset: CGFloat = switch alignment {
      case .center: (bounds.width - row.width) / 2
      case .trailing: bounds.width - row.width
      default: 0
      }
      for item in row.items {
        let yOffset = (row.height - item.size.height) / 2
        subviews[item.index].place(
          at: CGPoint(x: bounds.minX + xOffset + item.x, y: bounds.minY + row.y + yOffset),
          proposal: ProposedViewSize(item.size)
        )
      }
    }
  }
}
