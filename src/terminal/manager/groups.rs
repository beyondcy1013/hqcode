//! 终端分组归一化、颜色分配去重、角色持久化与按最近活跃/分组排序。

use std::{
    cmp::Ordering as CmpOrdering,
    collections::{HashMap, HashSet},
};

use anyhow::{Context, Result};
use terminal_core::session_sort_ordinal;

use super::super::{StoredTerminalSession, TerminalState};

pub(super) fn sorted_session_ids(state: &TerminalState) -> Vec<String> {
    let mut session_ids: Vec<String> = state.sessions_by_id.keys().cloned().collect();
    session_ids.sort_by(|left, right| compare_session_ids(left, right));
    session_ids
}

pub(super) fn compare_session_ids(left: &str, right: &str) -> CmpOrdering {
    session_sort_ordinal(left)
        .cmp(&session_sort_ordinal(right))
        .then_with(|| left.cmp(right))
}

fn normalize_terminal_group_color(value: Option<&str>) -> Result<Option<String>> {
    let Some(value) = value else {
        return Ok(None);
    };
    let value = value.trim();
    if value.is_empty() {
        return Ok(None);
    }
    anyhow::ensure!(
        value.len() <= 7
            && value.starts_with('#')
            && value[1..].len() == 6
            && value[1..]
                .chars()
                .all(|character| character.is_ascii_hexdigit()),
        "分组颜色必须使用 #RRGGBB 格式"
    );
    let mut normalized = String::with_capacity(7);
    normalized.push('#');
    normalized.push_str(&value[1..].to_ascii_lowercase());
    Ok(Some(normalized))
}

fn normalize_terminal_group_name(value: Option<&str>) -> Result<Option<String>> {
    const MAX_GROUP_NAME_CHARS: usize = 32;
    let Some(value) = value else {
        return Ok(None);
    };
    let normalized = value.trim();
    if normalized.is_empty() {
        return Ok(Some(String::new()));
    }
    anyhow::ensure!(
        normalized.chars().count() <= MAX_GROUP_NAME_CHARS,
        "分组名称不能超过 {MAX_GROUP_NAME_CHARS} 个字符"
    );
    anyhow::ensure!(!normalized.chars().any(char::is_control), "分组名称不能包含控制字符");
    Ok(Some(normalized.to_string()))
}

fn normalize_terminal_group_role(value: Option<&str>) -> Result<Option<String>> {
    let Some(value) = value else {
        return Ok(None);
    };
    let normalized = value.trim();
    if normalized.is_empty() {
        return Ok(Some(String::new()));
    }
    let normalized = match normalized.to_ascii_lowercase().as_str() {
        "super_admin" | "超级管理员" => "超级管理员",
        "manager" | "普通管理员" | "管理者" | "管理" | "计划者" | "planner" => {
            "普通管理员"
        }
        "executor" | "执行者" | "执行" | "worker" => "执行者",
        "reviewer" | "复核者" | "复核" => "复核者",
        _ => anyhow::bail!("分组角色只能是超级管理员、普通管理员、执行者或复核者"),
    };
    Ok(Some(normalized.to_string()))
}

#[cfg(test)]
mod terminal_super_admin_tests {
    use super::*;

    #[test]
    fn terminal_super_admin_role_normalization() {
        for role in ["super_admin", " SUPER_ADMIN ", "超级管理员"] {
            assert_eq!(
                normalize_terminal_group_role(Some(role))
                    .unwrap()
                    .as_deref(),
                Some("超级管理员")
            );
        }
        for role in ["manager", "管理者", "普通管理员"] {
            assert_eq!(
                normalize_terminal_group_role(Some(role))
                    .unwrap()
                    .as_deref(),
                Some("普通管理员")
            );
        }
        assert!(normalize_terminal_group_role(Some("invalid_role")).is_err());
    }

    #[test]
    fn terminal_super_admin_persists_beside_ordinary_manager() {
        let mut state = TerminalState::default();
        for id in ["s1", "s2", "s3"] {
            state
                .sessions_by_id
                .insert(id.into(), crate::terminal::tests::stored_test_terminal_session(id));
        }
        let members = vec!["s1".into(), "s2".into(), "s3".into()];
        let roles = [("s1", "super_admin"), ("s2", "manager"), ("s3", "executor")]
            .into_iter()
            .map(|(id, role)| crate::terminal::TerminalGroupRoleAssignment {
                session_id: id.into(),
                role: role.into(),
            })
            .collect::<Vec<_>>();
        update_session_group_locked(&mut state, "s2", &members, &roles, false, None, None).unwrap();
        assert_eq!(state.sessions_by_id["s1"].group_role, "超级管理员");
        assert_eq!(state.sessions_by_id["s2"].group_role, "普通管理员");
        let encoded = serde_json::to_vec(&state.sessions_by_id["s1"]).unwrap();
        let restored: StoredTerminalSession = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(restored.group_role, "超级管理员");
        // A name/order edit without role assignments must preserve both roles.
        update_session_group_locked(
            &mut state,
            "s2",
            &members,
            &[],
            true,
            None,
            Some("协作组".into()),
        )
        .unwrap();
        assert_eq!(state.sessions_by_id["s1"].group_role, "超级管理员");
        assert_eq!(state.sessions_by_id["s2"].group_role, "普通管理员");
        let invalid = vec![crate::terminal::TerminalGroupRoleAssignment {
            session_id: "s1".into(),
            role: "invalid_role".into(),
        }];
        assert!(
            update_session_group_locked(&mut state, "s2", &members, &invalid, false, None, None)
                .is_err()
        );
        assert_eq!(state.sessions_by_id["s1"].group_role, "超级管理员");
    }
}

fn terminal_group_color_slot(token: &str) -> f64 {
    let mut hash = 2_166_136_261u32;
    for byte in token.as_bytes() {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(16_777_619);
    }
    (hash % 360) as f64
}

pub(in crate::terminal) fn default_terminal_group_color(token: &str) -> String {
    default_terminal_group_color_avoiding(token, &std::collections::HashSet::new())
}

pub(super) fn default_terminal_group_color_avoiding(
    token: &str,
    used_colors: &std::collections::HashSet<String>,
) -> String {
    // Use a fixed golden-angle step after a collision. This keeps the result
    // stable across reloads while ensuring a newly created group does not
    // reuse a color already assigned to another group.
    let base_hue = terminal_group_color_slot(token);
    for attempt in 0..360 {
        let hue = (base_hue + f64::from(attempt) * 137.508) % 360.0;
        let hex = hsl_terminal_group_color(&format!("hsl({hue:.3} 76% 52%)"))
            .expect("canonical default group color should convert");
        if !used_colors.contains(&hex) {
            debug_assert_eq!(hex.len(), 7);
            return hex;
        }
    }
    // Even when the hue palette is exhausted, search the full RGB space
    // rather than returning an occupied color or panicking.
    (0..=0xff_ffffu32)
        .map(|rgb| format!("#{rgb:06x}"))
        .find(|color| !used_colors.contains(color))
        .expect("terminal groups cannot exhaust the full RGB color space")
}

pub(super) fn legacy_default_terminal_group_color(token: &str) -> String {
    let mut hash = 2_166_136_261u32;
    for byte in token.as_bytes() {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(16_777_619);
    }
    format!(
        "#{:02x}{:02x}{:02x}",
        64 + (hash & 0x7f),
        96 + ((hash >> 8) & 0x7f),
        160 + ((hash >> 16) & 0x5f)
    )
}

pub(in crate::terminal) fn hsl_terminal_group_color(value: &str) -> Option<String> {
    let rest = value.strip_prefix("hsl(")?.strip_suffix(")")?;
    let mut parts = rest.split_whitespace();
    let hue = parts.next()?;
    let saturation = parts.next()?;
    let lightness = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    let hue: f64 = hue.parse().ok()?;
    let saturation: f64 = saturation.strip_suffix('%')?.parse().ok()?;
    let lightness: f64 = lightness.strip_suffix('%')?.parse().ok()?;
    if !hue.is_finite() || !saturation.is_finite() || !lightness.is_finite() {
        return None;
    }
    if !(0.0..=360.0).contains(&hue)
        || !(0.0..=100.0).contains(&saturation)
        || !(0.0..=100.0).contains(&lightness)
    {
        return None;
    }

    let chroma = (1.0 - (2.0 * lightness / 100.0 - 1.0).abs()) * saturation / 100.0;
    let hue_prime = hue / 60.0;
    let secondary = chroma * (1.0 - (hue_prime.rem_euclid(2.0) - 1.0).abs());
    let base = lightness / 100.0 - chroma / 2.0;
    let (red, green, blue) = if hue_prime < 1.0 {
        (chroma, secondary, 0.0)
    } else if hue_prime < 2.0 {
        (secondary, chroma, 0.0)
    } else if hue_prime < 3.0 {
        (0.0, chroma, secondary)
    } else if hue_prime < 4.0 {
        (0.0, secondary, chroma)
    } else if hue_prime < 5.0 {
        (secondary, 0.0, chroma)
    } else {
        (chroma, 0.0, secondary)
    };
    Some(format!(
        "#{:02x}{:02x}{:02x}",
        ((red + base) * 255.0).round() as u8,
        ((green + base) * 255.0).round() as u8,
        ((blue + base) * 255.0).round() as u8
    ))
}

pub(in crate::terminal) fn normalize_stored_terminal_group_color(
    session: &mut StoredTerminalSession,
) -> bool {
    if session.group_token.is_empty() {
        return false;
    }
    if let Some(hex) = hsl_terminal_group_color(&session.group_color) {
        session.group_color = hex;
        true
    } else {
        false
    }
}

pub(in crate::terminal) fn update_session_group_locked(
    state: &mut TerminalState,
    session_id: &str,
    member_ids: &[String],
    group_roles: &[crate::terminal::TerminalGroupRoleAssignment],
    fixed_order: bool,
    group_color: Option<String>,
    group_name: Option<String>,
) -> Result<()> {
    let normalized_color = normalize_terminal_group_color(group_color.as_deref())?;
    let normalized_name = normalize_terminal_group_name(group_name.as_deref())?;
    let mut normalized_roles = HashMap::new();
    for assignment in group_roles {
        let id = assignment.session_id.trim();
        let role = normalize_terminal_group_role(Some(&assignment.role))?.unwrap_or_default();
        normalized_roles.insert(id.to_string(), role);
    }
    let old_token = state
        .sessions_by_id
        .get(session_id)
        .with_context(|| format!("会话 `{session_id}` 不存在"))?
        .group_token
        .clone();
    let (inherited_color, inherited_name, inherited_role) = if old_token.is_empty() {
        (None, None, None)
    } else {
        let stored = state.sessions_by_id.get(session_id);
        (
            stored
                .map(|session| session.group_color.clone())
                .filter(|color| !color.is_empty()),
            stored
                .map(|session| session.group_name.clone())
                .filter(|name| !name.is_empty()),
            stored
                .map(|session| session.group_role.clone())
                .filter(|role| !role.is_empty()),
        )
    };
    let mut members: Vec<String> = member_ids
        .iter()
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
        .collect();
    anyhow::ensure!(
        members
            .iter()
            .collect::<std::collections::HashSet<_>>()
            .len()
            == members.len(),
        "分组顺序不能包含重复终端"
    );
    if !members.iter().any(|id| id == session_id) {
        members.insert(0, session_id.to_string());
    }
    for id in &members {
        anyhow::ensure!(state.sessions_by_id.contains_key(id), "会话 `{id}` 不存在");
    }
    if member_ids.is_empty() {
        if !old_token.is_empty() {
            let mut remaining: Vec<String> = state
                .sessions_by_id
                .values()
                .filter(|session| session.group_token == old_token && session.id != session_id)
                .map(|session| session.id.clone())
                .collect();
            remaining.sort_by(|left, right| {
                session_group_order(state, left)
                    .cmp(&session_group_order(state, right))
                    .then_with(|| compare_session_ids(left, right))
            });
            if let Some(session) = state.sessions_by_id.get_mut(session_id) {
                session.group_token.clear();
                session.group_color.clear();
                session.group_name.clear();
                session.group_role.clear();
                session.group_order = 0;
                session.group_fixed_order = false;
            }
            if remaining.len() < 2 {
                for id in remaining {
                    if let Some(session) = state.sessions_by_id.get_mut(&id) {
                        session.group_token.clear();
                        session.group_color.clear();
                        session.group_name.clear();
                        session.group_role.clear();
                        session.group_order = 0;
                        session.group_fixed_order = false;
                    }
                }
            } else {
                for (index, id) in remaining.iter().enumerate() {
                    if let Some(session) = state.sessions_by_id.get_mut(id) {
                        session.group_order = index as u64 + 1;
                    }
                }
            }
        }
        return Ok(());
    }
    let token = if members.len() > 1 {
        (1u64..)
            .map(|n| format!("group-{n}"))
            .find(|token| {
                !state
                    .sessions_by_id
                    .values()
                    .any(|s| s.group_token == *token)
            })
            .unwrap()
    } else {
        String::new()
    };
    let target_session_path = state
        .sessions_by_id
        .get(session_id)
        .map(|s| s.path.clone())
        .unwrap_or_default();

    let same_project_duplicate = if let Some(ref color) = normalized_color {
        let color_lower = color.to_lowercase();
        !color_lower.is_empty()
            && state.sessions_by_id.values().any(|s| {
                !members.contains(&s.id)
                    && s.group_token != old_token
                    && !s.group_token.is_empty()
                    && s.path == target_session_path
                    && s.group_color.to_lowercase() == color_lower
            })
    } else {
        false
    };

    let effective_color = if token.is_empty() {
        String::new()
    } else if let Some(color) = normalized_color {
        if same_project_duplicate && old_token.is_empty() {
            let used_colors = state
                .sessions_by_id
                .values()
                .filter(|session| {
                    session.group_token != old_token && !members.contains(&session.id)
                })
                .filter(|session| !session.group_color.is_empty())
                .map(|session| session.group_color.to_lowercase())
                .collect();
            default_terminal_group_color_avoiding(&token, &used_colors)
        } else {
            color
        }
    } else {
        inherited_color.unwrap_or_else(|| {
            let used_colors = state
                .sessions_by_id
                .values()
                .filter(|session| {
                    session.group_token != old_token && !members.contains(&session.id)
                })
                .filter(|session| !session.group_color.is_empty())
                .map(|session| session.group_color.to_lowercase())
                .collect();
            default_terminal_group_color_avoiding(&token, &used_colors)
        })
    };
    let effective_name = if token.is_empty() {
        String::new()
    } else if let Some(name) = normalized_name {
        name
    } else {
        inherited_name.unwrap_or_default()
    };
    let default_role = if normalized_roles.is_empty() {
        inherited_role.unwrap_or_default()
    } else {
        String::new()
    };
    for (index, id) in members.iter().enumerate() {
        let session = state
            .sessions_by_id
            .get_mut(id)
            .expect("validated group member should exist");
        session.group_token = token.clone();
        session.group_color = effective_color.clone();
        session.group_name = effective_name.clone();
        session.group_role =
            if let Some(role) = normalized_roles.get(id).filter(|role| !role.is_empty()) {
                role.clone()
            } else if !session.group_role.is_empty() {
                session.group_role.clone()
            } else {
                default_role.clone()
            };
        session.group_fixed_order = fixed_order && !token.is_empty();
        session.group_order = if token.is_empty() {
            0
        } else {
            index as u64 + 1
        };
    }
    for (id, session) in &mut state.sessions_by_id {
        if !members.contains(id) && !old_token.is_empty() && session.group_token == old_token {
            session.group_token.clear();
            session.group_color.clear();
            session.group_name.clear();
            session.group_role.clear();
            session.group_order = 0;
        }
    }
    // A remaining singleton is no longer a group.
    let mut counts = std::collections::HashMap::new();
    for session in state.sessions_by_id.values() {
        *counts.entry(session.group_token.clone()).or_insert(0usize) += 1;
    }
    for session in state.sessions_by_id.values_mut() {
        if counts.get(&session.group_token) == Some(&1) {
            session.group_token.clear();
            session.group_color.clear();
            session.group_name.clear();
            session.group_role.clear();
            session.group_order = 0;
        }
    }
    Ok(())
}

pub(super) fn terminal_group_change_affected_ids(
    state: &TerminalState,
    session_id: &str,
    member_ids: &[String],
) -> Vec<String> {
    let mut ids: HashSet<String> = member_ids
        .iter()
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
        .collect();
    ids.insert(session_id.to_string());
    let previous_token = state
        .sessions_by_id
        .get(session_id)
        .map(|session| session.group_token.clone())
        .unwrap_or_default();
    if !previous_token.is_empty() {
        ids.extend(
            state
                .sessions_by_id
                .values()
                .filter(|session| session.group_token == previous_token)
                .map(|session| session.id.clone()),
        );
    }
    ids.into_iter().collect()
}

pub(in crate::terminal) fn sort_session_ids_by_recent_activity(
    state: &TerminalState,
    session_ids: &mut [String],
) {
    session_ids.sort_by(|left, right| {
        session_last_opened_at(state, right)
            .cmp(&session_last_opened_at(state, left))
            .then_with(|| session_created_at(state, right).cmp(&session_created_at(state, left)))
            .then_with(|| session_sort_ordinal(right).cmp(&session_sort_ordinal(left)))
            .then_with(|| right.cmp(left))
    });
    let mut groups: std::collections::HashMap<String, Vec<String>> =
        std::collections::HashMap::new();
    for id in session_ids.iter() {
        let token = session_group_token(state, id);
        if !token.is_empty() {
            groups
                .entry(token.to_string())
                .or_default()
                .push(id.clone());
        }
    }
    for members in groups.values_mut() {
        members.sort_by(|left, right| {
            session_group_order(state, left)
                .cmp(&session_group_order(state, right))
                .then_with(|| compare_session_ids(left, right))
        });
    }
    let mut result = Vec::with_capacity(session_ids.len());
    for id in session_ids.iter() {
        let token = session_group_token(state, id);
        if token.is_empty() {
            result.push(id.clone());
        } else if let Some(members) = groups.remove(token) {
            result.extend(members);
        }
    }
    session_ids.clone_from_slice(&result);
}

fn session_group_token<'a>(state: &'a TerminalState, session_id: &str) -> &'a str {
    state
        .sessions_by_id
        .get(session_id)
        .map(|session| session.group_token.as_str())
        .unwrap_or_default()
}

pub(super) fn session_group_order(state: &TerminalState, session_id: &str) -> u64 {
    state
        .sessions_by_id
        .get(session_id)
        .map(|session| session.group_order)
        .unwrap_or(0)
}

fn session_created_at(state: &TerminalState, session_id: &str) -> u64 {
    state
        .sessions_by_id
        .get(session_id)
        .map(|session| session.created_at)
        .unwrap_or_default()
}

fn session_last_opened_at(state: &TerminalState, session_id: &str) -> u64 {
    state
        .sessions_by_id
        .get(session_id)
        .map(|session| session.last_opened_at)
        .unwrap_or_default()
}
