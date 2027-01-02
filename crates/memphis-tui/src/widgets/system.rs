use crate::resources::Resources;
use ratatui::{
    layout::Rect,
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Block, BorderType, Borders, Paragraph},
    Frame,
};

const WIDTH: u16 = 29;
const GIB: f64 = 1024.0 * 1024.0 * 1024.0;

fn label(value: Option<u16>) -> String {
    value.map_or_else(|| "—".into(), |v| format!("{v}%"))
}

fn meter(name: &str, value: Option<u16>, accent: Color) -> [Line<'static>; 2] {
    let style = Style::default().fg(match value {
        Some(90..) => Color::LightRed,
        Some(75..) => Color::Yellow,
        _ => accent,
    });
    let count = usize::from(value.unwrap_or_default()) * 23 / 100;
    [
        Line::from(vec![
            Span::styled(format!("  {name:<16}"), Style::default().fg(Color::White)),
            Span::styled(
                format!("{:>7}", label(value)),
                style.add_modifier(Modifier::BOLD),
            ),
        ]),
        Line::from(vec![
            Span::raw("  "),
            Span::styled("━".repeat(count), style),
            Span::styled("─".repeat(23 - count), Style::default().fg(Color::DarkGray)),
        ]),
    ]
}

/// Reserve only the transcript area. The prompt, tools, and search never
/// change width or lose their bottom rows when the panel opens.
pub fn render_resources(frame: &mut Frame, area: Rect, data: Resources) -> Rect {
    let ram = data.ram.map(|v| v.percent_used());
    let disk = data.disk.map(|v| v.percent_used());
    let free = data
        .disk
        .map(|v| format!("{:.1} GiB", v.available as f64 / GIB))
        .unwrap_or_else(|| "—".into());
    if area.width < 94 || area.height < 13 {
        if area.height < 4 {
            return area;
        }
        let text = format!(
            " CPU {}  ·  RAM {}  ·  Dysk {}  ·  wolne {free}",
            label(data.cpu),
            label(ram),
            label(disk)
        );
        frame.render_widget(
            Paragraph::new(text).style(Style::default().fg(Color::Cyan)),
            Rect { height: 1, ..area },
        );
        return Rect {
            y: area.y + 1,
            height: area.height - 1,
            ..area
        };
    }
    let panel = Rect::new(area.right() - WIDTH, area.y, WIDTH, 13);
    let muted = Style::default().fg(Color::Gray);
    let mut lines = Vec::new();
    lines.extend(meter("CPU", data.cpu, Color::Cyan));
    lines.push(Line::raw(""));
    lines.extend(meter("RAM", ram, Color::LightBlue));
    let memory = data
        .ram
        .map(|v| {
            format!(
                "  {:.1} / {:.1} GiB",
                (v.total - v.available) as f64 / GIB,
                v.total as f64 / GIB
            )
        })
        .unwrap_or_default();
    lines.push(Line::styled(memory, muted));
    lines.push(Line::raw(""));
    lines.extend(meter("Dysk danych", disk, Color::LightGreen));
    lines.push(Line::styled(format!("  Wolne {free}"), muted));
    let block = Block::default()
        .borders(Borders::ALL)
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(Color::DarkGray))
        .title(Span::styled(
            " System ",
            Style::default()
                .fg(Color::Cyan)
                .add_modifier(Modifier::BOLD),
        ))
        .title_bottom(Line::styled(" co 2s · F4 ", muted).right_aligned());
    frame.render_widget(Paragraph::new(lines).block(block), panel);
    Rect {
        width: area.width - WIDTH,
        ..area
    }
}
