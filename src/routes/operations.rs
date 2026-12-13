use axum::{
    Router,
    routing::{delete, get, post},
};

use crate::{AppState, compile_service, deploy_service};

pub(super) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/build/compile", post(compile_service::request_compile))
        .route("/api/build/deploy", post(compile_service::request_deploy))
        .route("/api/build/test", post(compile_service::request_test))
        .route("/api/build/verify", post(compile_service::request_verify))
        .route("/api/build/simulate", post(compile_service::request_simulate))
        .route("/api/build/task", post(compile_service::request_task))
        .route("/api/build/compile/complete", post(compile_service::complete_compile_request))
        .route("/api/build/compile/status", get(compile_service::compile_status))
        .route(
            "/api/build/compile/requests/{request_id}",
            get(compile_service::compile_request_query),
        )
        .route(
            "/api/build/compile/requests/{request_id}/return",
            post(compile_service::update_compile_request_return),
        )
        .route("/api/build/requests/{request_id}", get(compile_service::compile_request_query))
        .route(
            "/api/build/requests/{request_id}/return",
            post(compile_service::update_compile_request_return),
        )
        .route("/api/build/compile/history", delete(compile_service::clear_compile_history))
        .route("/api/build/compile/notify", post(compile_service::notify_compile_terminal))
        .route("/api/task/run", post(compile_service::request_task))
        .route("/api/task/status", get(compile_service::compile_status))
        .route("/api/task/requests/{request_id}", get(compile_service::compile_request_query))
        .route(
            "/api/task/requests/{request_id}/return",
            post(compile_service::update_compile_request_return),
        )
        .route("/api/task/complete", post(compile_service::complete_compile_request))
        .route("/api/task/history", delete(compile_service::clear_compile_history))
        .route("/api/task/notify", post(compile_service::notify_compile_terminal))
        .route("/api/service/deploy", post(deploy_service::deploy_service))
}
