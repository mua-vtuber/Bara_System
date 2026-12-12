/**
 * graph-edge-types.ts — 서버 그래프 빌드와 대시보드 그래프 화면이 함께 쓰는 간선 type 이름.
 *
 * 서버(server-internal/routes/graph-*.ts)가 이 이름으로 간선을 만들고, 대시보드
 * (web/dashboard/graph/layout/radial-hierarchy.ts)가 같은 이름으로 주 부모를 고른다.
 * 대시보드 그래프 화면은 브라우저용으로 묶이므로(`bun build --target browser`), 이 파일은
 * 어떤 모듈도 가져오지 않는다. 서버 라우트 파일(graph-nodes-shared.ts)에 두면 그 파일이
 * 가져오는 DB·파일 읽기 모듈까지 브라우저 묶음에 끌려 들어가 빌드가 깨진다.
 * 서버 쪽은 graph-nodes-shared.ts 가 이 값을 그대로 다시 내보낸다.
 */

/**
 * 글 → 1급 엔티티(works 행) 구조 간선의 type.
 *
 * graph-augment 가 분리 잎 개념을 거쳐 합류한 works 행을 글의 주 부모로 승격할 때
 * 이 type 으로 간선을 그린다. buildHierarchy(radial-hierarchy.ts)는 이 type 을
 * STRUCTURAL_PRIORITY 70(parent_of 40 < 70 < member_of 90 < owns_memory 100)으로
 * 받아, 글이 매체 허브(소설) mention 60 이 아니라 자기 works 행 아래 직접 매달리게 한다.
 * from = works 행(부모) · to = 글(자식) 컨벤션(PARENT_IS_FROM).
 */
export const MENTION_ENTITY_EDGE_TYPE = "mentions_entity";

/**
 * 사람 주체 글(node_person_edges 보유)의 글 → works 행 곁다리 간선 type(plan G4·Q2-4).
 *
 * 사람 주체 글(#사람: 선언이 글→person mention 을 만든 글)은 작품을 mention 하되 작품이
 * 글의 주 부모가 되면 안 된다(주 부모 = 사람). 그래서 글→works 행 간선을 부모 승격
 * type(MENTION_ENTITY_EDGE_TYPE·prio 70) 대신 이 비부모 type 으로 만든다. 이 문자열은
 * radial-hierarchy.ts 의 PARENT_IS_FROM·PARENT_IS_TO 어디에도 들지 않으므로 buildHierarchy
 * 가 부모 후보로 쓰지 않고 cross-edge(곁다리 선)로만 남긴다. 그러면 글의 주 부모가 글→사람
 * mention(60) 이 되고 작품과는 옆 연결만 유지된다. web edges.ts 의 edgeKind 도 이 미등록
 * type 을 memory_link(글 연결선 색)로 처리하므로 web 색 분기 추가가 필요 없다.
 */
export const MENTION_ENTITY_SIDE_EDGE_TYPE = "mentions_entity_side";
