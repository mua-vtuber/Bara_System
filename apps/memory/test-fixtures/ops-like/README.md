# 운영형 합성 평가 자료 (ops-like)

운영 서버에 실제로 쌓이는 글과 성격이 비슷한 합성 글 모음과, 그 글로 검색 품질을 재는 문항이다.
글·사람 이름·가게 이름·프로젝트는 모두 지어낸 것이며 실제 사람이나 실제 프로젝트와 관계없다.

실행: `apps/memory` 에서 `bun run eval:ops-like -- --out <저장소 밖 폴더>`.
실행기 코드: `apps/memory/src/eval/ops-like/`.

## 파일

| 파일 | 내용 |
|---|---|
| `records-warehouse.yaml` | AI 기록형 — 지어낸 프로젝트 "창고지기"(재고 관리 웹앱) |
| `records-stargame.yaml` | AI 기록형 — "별똥줍기"(Godot 모바일 게임) |
| `records-waterway.yaml` | AI 기록형 — "물길"(하천 수위 수집·알림) |
| `records-bookmark.yaml` | AI 기록형 — "책갈피"(독서 기록 앱) |
| `memos.yaml` | 사람 메모형(펫 앱에 적는 짧은 메모) |
| `questions-answered.yaml` | 답 있는 문항 |
| `questions-unanswered.yaml` | 답 없는 문항 |
| `e2e-small/` | 무거운 통합 시험용 작은 자료(같은 형식, 개수 규칙 없음) |

`records-*.yaml` 이름을 가진 파일은 모두 프로젝트 기록 파일로 읽힌다.

## AI 기록 파일 형식

```yaml
project: 창고지기        # 프로젝트 이름 — 본문 사슬의 프로젝트 이름과 같아야 한다
category: 코딩           # 사슬의 대분류 값
records:
  - key: wh-01           # 자료 전체에서 유일
    tool: save_decision  # save_decision | save_idea | save_question | save_preference | store_memory
    daysAgo: 95          # 며칠 전에 쓴 글인지
    groups: [changed_fact:wh-db]   # 선택. '<종류>:<id>'
    content: |-
      #프로젝트:코딩, #코딩:창고지기, #AI기록, 본문...
```

- 본문은 `#프로젝트:<대분류>, #<대분류>:<프로젝트>, #AI기록, ` 사슬로 시작한다.
- 길이 구간(사슬 뒤 본문 글자 수): 짧음 300~600, 중간 600~1200, 긴 글 1500~3000,
  청크 없는 긴 글(long_unchunked) 1050~1450(중간과 겹치는 1200 이하는 중간으로 센다).
  긴 글은 서버 청크 함수가 여러 청크로 나누는 글이어야 하고, 나머지는 나뉘면 안 된다.
- 영어·코드가 섞인 긴 AI 기록(long_mixed 문항의 정답 글)은 글자 수 구간을 두지 않는다. 대신 청크로
  나뉘지 않아야 하고(추정 토큰 2000 이하), 실제 토큰 수는 아래 확정 검사가 본다.
- 묶음 종류:
  - `same_topic` — 같은 주제의 서로 다른 글 2~4건(충돌이 아니다).
  - `changed_fact` — 같은 사실이 나중에 바뀐 글 한 쌍(옛 글 → 새 글).
  - `near_dup` — 거의 같은 글 한 쌍(말만 조금 다름).
  - `exact_dup` — 글자까지 같은 글 한 쌍.
  - `cross_project` — 다른 두 프로젝트의 같은 주제 글 한 쌍.

## 사람 메모 형식

```yaml
memos:
  - key: m01
    traits: [relative_date]   # relative_date | place | person | standing_preference | pseudo_preference
    daysAgo: 0
    content: 내일 오전 10시 반 치과 스케일링 예약...
```

- 10~150자. 사슬은 없거나 `#일상:건강,` 같은 짧은 태그 하나.
- `standing_preference` 는 사용자 자신의 지속되는 호불호, `pseudo_preference` 는 호불호처럼
  보이지만 아닌 것(남의 취향, 한 번의 기분). 둘을 함께 달 수 없다.
- "내일", "오늘" 같은 상대 날짜 말이 든 메모는 `daysAgo: 0` 으로 둔다. 아래 시각 옮기기가
  서버가 계산한 사건 날짜(`event_at`, `event_until`)는 건드리지 않기 때문이다.

## 문항 형식

답 있는 문항:

```yaml
questions:
  - id: d01
    query: ...
    categories: [detail]          # detail | project_scope | date | kind | plain | tail | long_mixed | identifier (여러 개 가능)
    scope: 창고지기               # 선택. 있으면 MCP scope.projectId 로 넘긴다
    pair: p02                     # 선택. 같은 물음을 다른 범위로 묻는 짝 문항
    paraphrased: true             # 글의 낱말을 그대로 쓰지 않았는지
    detail: { key: wh-01, phrase: ... }   # detail 범주일 때. 두 번째 청크 이후에만 있는 구절
    tail: { key: wh-19, phrase: ... }     # tail 범주일 때. 청크 없는 긴 글의 뒤쪽에만 있는 구절
    answerPhrase: ...             # 선택(tail·long_mixed·identifier 는 필수). 정답 글 본문에 그대로 있는 짧은 답 구절
    answers: [[wh-01]]            # key 묶음 목록. 묶음 사이는 모두 찾아야 함, 묶음 안은 하나면 됨
    why: 한 줄 설명
```

답 없는 문항은 `id`, `query`, `category`(same_project_vocab | off_topic | identifier), `scope`(선택), `why` 를 가진다.

## 단계 D 보강 문항 (2026-12-08 결점 수정 단계 D 의 D0)

리랭커는 (질의, 글) 한 쌍을 512토큰에서 자르는데, 청크로 나눌지는 추정 토큰 2000 으로 정한다. 그래서
"청크는 없지만 리랭커 창보다 긴 글"의 뒷부분을 재는 문항이 따로 필요하다.

- `tail`: 청크 없는 긴 한글 글(본문 1050~1450자) 3건과, 글마다 문항 2개(하나는 다른 말로 묻기). 구절은
  본문 1,000자 이후에만 있고, 앞부분만 같은 경쟁 글(짧음·중간) 2건씩에는 없다.
- `long_mixed`: 영어 문장과 코드가 섞인 긴 AI 기록 3건(지금 추정기로는 2000 아래라 청크 없음, 실제 토큰
  1,000~4,500, 그중 2건은 1,900 이상·리랭커 창 5개 이상). 정답 위치는 5번째 창 이후 가운데·글 끝·앞.
  **단계 F 의 첫 작업이 토큰 추정기를 고치면 이 글들은 청크로 나뉘어 `long_mixed` 수치가 움직인다.**
  그때의 평가 보고서에 이 사실을 적는다.
- `identifier`: 지어낸 커밋 해시·함수 이름이 든 AI 기록 2건과 그것을 묻는 문항 2개, 저장된 적 없는 해시를
  묻는 답 없는 문항 1개. 해시·이름은 모두 지어낸 것이다(이 저장소의 커밋·코드에 없음을 확인했다).
- 이 세 묶음의 문항은 모두 정답 글의 프로젝트 범위(`scope`)로 묻는다. 범위 없이 부른 `recall_context` 는
  프로젝트 없는 기억만 보기 때문이다.

빠른 검사는 `src/eval/ops-like/fixture-integrity.ts`(글자 수·청크 여부·구절 위치·식별자·답 구절),
확정 검사는 `src/eval/ops-like/fixture-tail-tokens.int.test.ts`(리랭커 토크나이저로 실제 토큰 수·창 수·
정답 창 번호·구절 시작 토큰 위치)다. 창 나누기: 창 = 512 − 특수 토큰(토크나이저로 잼) − 질의 토큰,
겹침 64(창이 작으면 창의 1/4).

## 지표의 정의

- recall@k·MRR 은 **응답 앞 k 줄** 기준이다. 응답을 앞 k 줄로 먼저 자르고, 그 줄들이 가리키는 글 key 로
  정답 묶음을 센다. MRR 은 정답 key 가 처음 나온 줄 번호(1부터)의 역수다. 같은 글의 원본과 청크가 두 줄을
  차지하면 두 자리를 쓴 것으로 센다(2026-12-08 단계 D 부터. 그 전 수치는 "서로 다른 글 k 개" 기준이라 직접
  비교하지 않는다).
- `recallContextAnswerCoverage`: `answerPhrase` 가 있는 문항마다 그 문항의 질의·범위로 `recall_context` 를
  부르고(budget·limit 은 서버 기본값), 응답 `memoryBlock` 에 그 구절이 공백 정규화 뒤 들어 있는 문항의 비율
  (전체·범주별). 정의의 단일 출처는 단계 E 설계 7.3 이다. 범위 없는 `detail` 문항에는 `answerPhrase` 를 두지
  않았다 — 정답이 모두 프로젝트 글이라 범위 없는 `recall_context` 로는 늘 0 이 되기 때문이다.

## 저장 시각 옮기기 (저장 단계에서 실행기가 DB 에 직접 쓰는 유일한 곳)

글은 실제 MCP 도구와 펫 `/ingest` 로 저장하므로 저장 시각이 모두 "지금" 이 된다. 실행기는 글 하나를
저장한 직후, 그 저장으로 새로 생긴 노드(원본·청크·정규식 조각)의 `created_at`, `updated_at`,
`last_accessed_at`, `last_mentioned_at` 을 `daysAgo` 일 전으로 옮긴다. 코드는
`src/eval/ops-like/save-phase.ts` 의 `shiftWriteTimes()` 한 곳뿐이다. 중복으로 거절돼 기존 노드를
가리키게 된 글은 옮기지 않는다.

날짜 말이 든 문항("지난주", "어제", "그저께", "3일 전")은 이 옮긴 저장 시각에 맞춰 정답을 정했다.
"지난주" 는 지난 월요일~일요일이므로, 정답 글은 `daysAgo: 7` 로 두어 실행하는 요일과 관계없이
지난주에 들도록 했다.

## 같은 자료면 같은 결과 (결정성)

실행기는 두 가지 장치로 같은 자료·같은 코드면 실행마다 같은 결과가 나오게 한다.

1. **조회마다 저장 직후 상태로 되돌린다.** 운영 검색은 돌려준 노드의 접근 시각(`last_accessed_at`)과
   접근 횟수(`access_count`)를 고치고, 접근 시각은 다음 검색의 최근성 점수에 들어간다. 그대로 두면 앞
   문항이 건드린 노드가 뒤 문항에서 위로 올라와, 문항 순서와 앞 문항 결과에 따라 뒤 문항 결과가 바뀐다.
   실행기는 저장이 끝난 직후 이 두 칸을 찍어 두고, 조회 호출(search_memory·REST /search·recall_context·
   get_profile) 한 번 앞마다 그 값으로 되돌린다. 되돌린 뒤 노드 표 전체가 저장 직후와 같은지 확인하고,
   다르면(운영 코드가 조회 중에 다른 칸을 쓰게 바뀌면) 오류로 멈춘다. 코드:
   `src/eval/ops-like/query-isolation.ts`. 조회 단계에서 실행기가 DB 에 쓰는 곳은 여기뿐이다.
2. **개념 통로의 동점 순서는 운영 코드가 고정한다(실행기 장치 아님).** 서버는 개념 id 를 무작위
   UUID(`crypto.randomUUID()`)로 만든다. 예전에는 검색의 개념 통로(`src/db/store-internal/search-repo-vec-fts.ts`
   `getNodesByConcepts`)가 점수가 같은 후보의 앞뒤를 이 id 를 색인으로 읽은 순서대로 남겨, 같은 자료를
   저장해도 실행마다 일부 문항 순위가 달랐다. 2026-12-08 에 운영 코드가 동점을 노드 번호 오름차순으로
   가르게 고쳤으므로, 실행기는 id 에 손대지 않는다.

1번 장치 때문에 이 평가는 "조회가 쌓이며 남기는 접근 기록의 효과"(자주 찾은 기억이 위로 오는 것)를 재지
않는다. 모든 문항은 아무도 조회한 적 없는 저장 직후 상태에서 묻는다.

