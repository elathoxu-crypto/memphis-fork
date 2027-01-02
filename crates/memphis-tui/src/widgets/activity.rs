//! Live provider phase and recent tool outcomes. The transcript keeps its
//! space on short screens. F6 expands the same list on larger displays.

use ratatui::{
    buffer::Buffer,
    layout::Rect,
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Block, BorderType, Borders, Paragraph, Widget},
};
use unicode_width::UnicodeWidthStr;

use crate::app::{LivePhase, ToolActivity, ToolOutcome, TurnStage};
use crate::sanitize::sanitize_for_tui;

const MAX_VISIBLE_CALLS: usize = 3;
const EXPANDED_CALLS: usize = 10;

pub struct ToolActivityStrip<'a> {
    activity: &'a [ToolActivity],
    phase: Option<LivePhase>,
    frame: usize,
    expanded: bool,
}

impl<'a> ToolActivityStrip<'a> {
    pub fn new(activity: &'a [ToolActivity]) -> Self {
        Self {
            activity,
            phase: None,
            frame: 0,
            expanded: false,
        }
    }

    pub fn with_phase(mut self, phase: Option<LivePhase>, frame: usize) -> Self {
        self.phase = phase;
        self.frame = frame;
        self
    }

    pub fn expanded(mut self, expanded: bool) -> Self {
        self.expanded = expanded;
        self
    }

    fn visible_calls(&self) -> usize {
        self.activity.len().min(if self.expanded {
            EXPANDED_CALLS
        } else {
            MAX_VISIBLE_CALLS
        })
    }

    pub fn height(&self) -> u16 {
        let rows = self.visible_calls() + usize::from(self.phase.is_some());
        if rows == 0 {
            0
        } else {
            rows as u16 + 2
        }
    }

    fn phase_line(&self, phase: LivePhase, width: usize) -> Line<'static> {
        let stage = phase
            .stage_seconds
            .map(|s| format!(" · {s}s"))
            .unwrap_or_default();
        let description = match phase.stage {
            TurnStage::Thinking => "Rozumowanie · sygnał modelu".into(),
            TurnStage::Waiting if phase.actions > 0 => {
                "Oczekiwanie na odpowiedź po narzędziu".into()
            }
            TurnStage::Waiting => "Oczekiwanie na pierwszy fragment".into(),
            TurnStage::Writing => format!("Odebrano {} znaków", phase.output_chars),
            TurnStage::Tool => "Obsługa żądania narzędzia".into(),
            TurnStage::Result => "Przetwarzanie wyniku".into(),
            TurnStage::Cancelling => "Oczekiwanie na potwierdzenie przerwania".into(),
            TurnStage::Preparing => "Przygotowanie kontekstu rozmowy".into(),
        };
        let request = if phase.requests == 0 {
            String::new()
        } else {
            format!("  ·  model #{}", phase.requests)
        };
        Line::styled(
            clip_to_width(&format!("  {description}{stage}{request}"), width),
            Style::default().fg(Color::LightBlue),
        )
    }

    /// One tool call: the mark, the label, the state and the duration.
    ///
    /// The summary is clipped to whatever room is left after the label
    /// and the duration — the duration is never the thing that gets
    /// pushed out of the strip.
    fn call_line(call: &ToolActivity, width: usize) -> Line<'static> {
        let (mark, color) = call.outcome_mark();
        let label = sanitize_for_tui(&call.label());
        let state = call.state_label();
        let duration = match call.outcome {
            ToolOutcome::Pending => call
                .started
                .map(|at| format!("{}s", at.elapsed().as_secs()))
                .unwrap_or_default(),
            ToolOutcome::Unknown => String::new(),
            _ => call.duration_label(),
        };
        let prefix = format!("{mark} ");
        let suffix = if duration.is_empty() {
            format!(" {state}")
        } else {
            format!(" {state} {duration}")
        };
        let fixed = prefix.width() + suffix.width();
        let label = clip_to_width(&label, width.saturating_sub(fixed));
        let extra = width.saturating_sub(fixed + label.width());
        let summary = sanitize_for_tui(&call.summary()).replace(['\n', '\t'], " ");
        let detail = if summary.is_empty() || summary == label || summary.starts_with("error:") {
            String::new()
        } else {
            clip_to_width(&format!("  {summary}"), extra)
        };
        let padding = " ".repeat(extra.saturating_sub(detail.width()));
        let spans = vec![
            Span::styled(prefix, Style::default().fg(color)),
            Span::styled(
                label,
                Style::default()
                    .fg(Color::White)
                    .add_modifier(Modifier::BOLD),
            ),
            Span::styled(detail, Style::default().fg(Color::Gray)),
            Span::raw(padding),
            Span::styled(suffix, Style::default().fg(color)),
        ];
        Line::from(spans)
    }
}

/// Clip a string to a number of terminal columns.
///
/// The width is measured in columns, not characters: a CJK character
/// takes two columns, and clipping by character count would push the
/// line past the edge of the strip and cut the duration off.
fn clip_to_width(value: &str, width: usize) -> String {
    if width == 0 {
        return String::new();
    }
    if UnicodeWidthStr::width(value) <= width {
        return value.to_string();
    }
    let mut out = String::new();
    let mut used = 0usize;
    for ch in value.chars() {
        let ch_width = UnicodeWidthStr::width(ch.to_string().as_str());
        // One column is reserved for the ellipsis.
        if used + ch_width > width.saturating_sub(1) {
            break;
        }
        out.push(ch);
        used += ch_width;
    }
    out.push('…');
    out
}

impl Widget for ToolActivityStrip<'_> {
    fn render(self, area: Rect, buf: &mut Buffer) {
        if area.width == 0 || area.height == 0 {
            return;
        }
        // The block's border eats two columns; the text lives in what
        // is left, and the clipping has to know that.
        let width = (area.width as usize).saturating_sub(2);

        let mut lines: Vec<Line<'static>> = Vec::new();
        let rows = area.height.saturating_sub(2) as usize;
        let reserve_phase = self.phase.is_some() && (rows > 1 || self.activity.is_empty());
        if let Some(phase) = self.phase.filter(|_| reserve_phase) {
            lines.push(self.phase_line(phase, width));
        }
        let visible = self.visible_calls().min(rows.saturating_sub(lines.len()));
        for call in &self.activity[self.activity.len() - visible..] {
            lines.push(Self::call_line(call, width));
        }

        let block = Block::default()
            .borders(Borders::ALL)
            .border_type(BorderType::Rounded)
            .border_style(Style::default().fg(Color::DarkGray))
            .title(Span::styled(
                match self.phase {
                    Some(LivePhase {
                        stage,
                        seconds,
                        actions,
                        ..
                    }) => {
                        let label = match stage {
                            TurnStage::Preparing => "Przygotowanie",
                            TurnStage::Waiting => "Czekam na model",
                            TurnStage::Thinking => "Model analizuje",
                            TurnStage::Writing => "Pisanie odpowiedzi",
                            TurnStage::Tool => "Wywołanie narzędzia",
                            TurnStage::Result => "Wynik narzędzia",
                            TurnStage::Cancelling => "Zatrzymywanie",
                        };
                        let pulse = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧"][self.frame % 8];
                        format!(" {pulse} {label} · {seconds}s · Akcje {actions} ")
                    }
                    None => " tools ".to_string(),
                },
                Style::default()
                    .fg(Color::Cyan)
                    .add_modifier(Modifier::BOLD),
            ));

        let block = if width >= 32 && self.activity.len() > MAX_VISIBLE_CALLS {
            let toggle = if self.expanded {
                "F6 zwiń"
            } else {
                "F6 rozwiń"
            };
            block.title_bottom(
                Line::styled(
                    format!(" {visible}/{} · {toggle} ", self.activity.len()),
                    Style::default().fg(Color::Cyan),
                )
                .right_aligned(),
            )
        } else {
            block
        };
        Paragraph::new(lines).block(block).render(area, buf);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn thinking_is_visible_before_the_first_tool_and_releases_the_space() {
        let mut terminal = Terminal::new(TestBackend::new(54, 3)).unwrap();
        let strip = ToolActivityStrip::new(&[]).with_phase(
            Some(LivePhase {
                stage: TurnStage::Thinking,
                seconds: 9,
                stage_seconds: Some(3),
                requests: 2,
                actions: 0,
                output_chars: 0,
            }),
            0,
        );
        assert_eq!(strip.height(), 3);
        terminal
            .draw(|frame| frame.render_widget(strip, frame.area()))
            .unwrap();
        let row: String = (0..54)
            .map(|x| terminal.backend().buffer()[(x, 0)].symbol())
            .collect();
        assert!(row.contains("Model analizuje · 9s · Akcje 0"));
        let status: String = (0..54)
            .map(|x| terminal.backend().buffer()[(x, 1)].symbol())
            .collect();
        assert!(
            status.contains("Rozumowanie") && status.contains("3s") && status.contains("model #2")
        );
        assert_eq!(ToolActivityStrip::new(&[]).height(), 0);
    }

    use ratatui::backend::TestBackend;
    use ratatui::Terminal;

    fn call(
        id: &str,
        name: &str,
        display: &str,
        outcome: ToolOutcome,
        elapsed_ms: u64,
    ) -> ToolActivity {
        ToolActivity {
            id: id.to_string(),
            name: name.to_string(),
            display: display.to_string(),
            outcome,
            elapsed_ms,
            started: None,
        }
    }

    fn render(activity: &[ToolActivity], width: u16, height: u16) -> String {
        let backend = TestBackend::new(width, height);
        let mut terminal = Terminal::new(backend).unwrap();
        terminal
            .draw(|frame| {
                frame.render_widget(ToolActivityStrip::new(activity), frame.area());
            })
            .unwrap();
        let buffer = terminal.backend().buffer().clone();
        (0..buffer.area.height)
            .map(|y| {
                (0..buffer.area.width)
                    .map(|x| buffer.cell((x, y)).unwrap().symbol().to_string())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn expanded_list_shows_more_actions_and_live_durations() {
        let mut calls = vec![call("1", "memphis_exec", "git diff", ToolOutcome::Succeeded, 23); 7];
        let last = calls.last_mut().unwrap();
        last.outcome = ToolOutcome::Pending;
        last.started = Some(std::time::Instant::now() - std::time::Duration::from_secs(8));
        let strip = ToolActivityStrip::new(&calls).expanded(true);
        assert_eq!(strip.height(), 9);
        let mut terminal = Terminal::new(TestBackend::new(54, 9)).unwrap();
        terminal
            .draw(|frame| frame.render_widget(strip, frame.area()))
            .unwrap();
        let row: String = (0..54)
            .map(|x| terminal.backend().buffer()[(x, 7)].symbol())
            .collect();
        assert!(
            row.contains("git diff") && row.contains("running 8s"),
            "{row}"
        );
    }

    #[test]
    fn a_pending_call_says_it_is_running_and_not_that_it_succeeded() {
        let activity = vec![call("c1", "memphis_exec", "", ToolOutcome::Pending, 0)];
        let content = render(&activity, 60, 5);
        assert!(content.contains("running"), "got:\n{content}");
        assert!(content.contains("exec"), "got:\n{content}");
        assert!(
            !content.contains("ok "),
            "a pending call is not ok:\n{content}"
        );
        assert!(
            !content.contains('✓'),
            "a pending call is not a success:\n{content}"
        );
    }

    #[test]
    fn a_finished_call_shows_its_state_and_its_real_duration() {
        let activity = vec![call(
            "c1",
            "memphis_chain_verify",
            "chain verify ok=86",
            ToolOutcome::Succeeded,
            1_500,
        )];
        let content = render(&activity, 60, 5);
        assert!(content.contains("chain verify"), "got:\n{content}");
        assert!(content.contains("ok=86"), "got:\n{content}");
        assert!(content.contains("1.5s"), "got:\n{content}");
        assert!(content.contains('✓'), "got:\n{content}");
    }

    #[test]
    fn a_failed_call_is_marked_as_failed() {
        let activity = vec![call(
            "c1",
            "memphis_vault_list",
            "error: locked",
            ToolOutcome::Failed,
            900,
        )];
        let content = render(&activity, 60, 5);
        assert!(content.contains('✗'), "got:\n{content}");
        assert!(content.contains("failed"), "got:\n{content}");
        assert!(content.contains("900ms"), "got:\n{content}");
    }

    #[test]
    fn an_unknown_outcome_is_not_reported_as_success() {
        let activity = vec![call("c1", "memphis_exec", "", ToolOutcome::Unknown, 0)];
        let content = render(&activity, 60, 5);
        assert!(content.contains("outcome unknown"), "got:\n{content}");
        assert!(
            !content.contains('✓'),
            "unknown is not a success:\n{content}"
        );
        assert!(
            !content.contains('✗'),
            "unknown is not a failure:\n{content}"
        );
    }

    #[test]
    fn at_most_three_calls_are_shown_newest_last() {
        let activity = vec![
            call("c1", "memphis_one", "one", ToolOutcome::Succeeded, 1),
            call("c2", "memphis_two", "two", ToolOutcome::Succeeded, 2),
            call("c3", "memphis_three", "three", ToolOutcome::Succeeded, 3),
            call("c4", "memphis_four", "four", ToolOutcome::Succeeded, 4),
        ];
        let content = render(&activity, 60, 6);
        assert!(
            !content.contains("one"),
            "the oldest call scrolled out:\n{content}"
        );
        assert!(content.contains("two"), "got:\n{content}");
        assert!(content.contains("three"), "got:\n{content}");
        assert!(content.contains("four"), "got:\n{content}");
        let two = content.find("two").unwrap();
        let four = content.find("four").unwrap();
        assert!(two < four, "the newest call reads last:\n{content}");
    }

    #[test]
    fn short_panel_prioritizes_newest_call() {
        let activity = vec![
            call("one", "memphis_one", "first", ToolOutcome::Succeeded, 1),
            call("two", "memphis_two", "second", ToolOutcome::Succeeded, 1),
            call("three", "memphis_three", "third", ToolOutcome::Succeeded, 1),
        ];
        let content = render(&activity, 50, 3);
        assert!(content.contains("three"), "{content}");
        assert!(!content.contains("one"), "{content}");
    }

    #[test]
    fn a_narrow_terminal_keeps_the_label_and_drops_the_summary() {
        let activity = vec![call(
            "c1",
            "memphis_chain_verify",
            "chain verify ok=86 blocks verified",
            ToolOutcome::Succeeded,
            1_500,
        )];
        let content = render(&activity, 24, 5);
        assert!(content.contains("chain verify"), "got:\n{content}");
        assert!(
            content.contains("1.5s"),
            "the duration survives:\n{content}"
        );
    }

    #[test]
    fn a_short_terminal_renders_what_it_can() {
        let activity = vec![call(
            "c1",
            "memphis_exec",
            "exec ran",
            ToolOutcome::Succeeded,
            10,
        )];
        let content = render(&activity, 40, 1);
        // A one-row strip has no room for a border; ratatui drops the
        // text rather than panicking.
        assert!(
            !content.contains("✓"),
            "no outcome fits in a one-row strip: {content}"
        );
    }

    #[test]
    fn wide_characters_do_not_push_the_duration_off_the_edge() {
        let activity = vec![call(
            "c1",
            "memphis_exec",
            "実行中 実行中 実行中",
            ToolOutcome::Succeeded,
            2_000,
        )];
        let content = render(&activity, 30, 5);
        assert!(
            content.contains("2.0s"),
            "the duration survives:\n{content}"
        );
    }

    #[test]
    fn the_strip_has_no_height_without_calls() {
        assert_eq!(ToolActivityStrip::new(&[]).height(), 0);
        let activity = vec![call("c1", "memphis_exec", "x", ToolOutcome::Succeeded, 1)];
        assert_eq!(ToolActivityStrip::new(&activity).height(), 3);
    }
}
